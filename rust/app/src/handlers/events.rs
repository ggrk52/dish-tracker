use crate::state::AppStateContainer;
use async_stream::stream;
use axum::{
    extract::State,
    http::header,
    response::{
        sse::{Event, Sse},
        IntoResponse, Response,
    },
};
use std::convert::Infallible;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

pub async fn events_handler(State(app): State<AppStateContainer>) -> Response {
    let initial_json = app.inner.read().await.json_str.clone();
    let mut rx = BroadcastStream::new(app.sse_tx.subscribe());

    let event_stream = stream! {
        yield Ok::<_, Infallible>(
            Event::default()
                .event("state_update")
                .data(initial_json)
        );

        let mut interval = tokio::time::interval(Duration::from_secs(20));
        // Interval tick completes immediately on start, skip first
        interval.tick().await;

        loop {
            tokio::select! {
                msg = rx.next() => {
                    match msg {
                        Some(Ok(data)) => {
                            yield Ok(
                                Event::default()
                                    .event("state_update")
                                    .data(data)
                            );
                        }
                        Some(Err(_)) => continue,
                        None => break,
                    }
                }
                _ = interval.tick() => {
                    yield Ok(Event::default().comment("ping"));
                }
            }
        }
    };

    let sse_resp = Sse::new(event_stream);
    let mut resp = sse_resp.into_response();
    let headers = resp.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        "no-cache, no-transform".parse().unwrap(),
    );
    headers.insert(header::CONNECTION, "keep-alive".parse().unwrap());
    headers.insert("X-Accel-Buffering", "no".parse().unwrap());
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*".parse().unwrap());

    resp
}

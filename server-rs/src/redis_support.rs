use redis::{Cmd, FromRedisValue, aio::MultiplexedConnection};
use std::{sync::Arc, time::Duration};
use tokio::sync::{Mutex, Semaphore};

pub struct Redis {
    pub client: Option<redis::Client>,
    pub origin: String,
    pub publications: Arc<Semaphore>,
    connection: Mutex<Option<MultiplexedConnection>>,
    configured: bool,
}
impl Redis {
    pub fn new(url: &str) -> Self {
        Self {
            client: if url.is_empty() {
                None
            } else {
                redis::Client::open(url).ok()
            },
            origin: crate::config::read("INSTANCE_ID")
                .or_else(|| crate::config::read("HOSTNAME"))
                .unwrap_or_else(crate::core::id),
            connection: Mutex::new(None),
            publications: Arc::new(Semaphore::new(100)),
            configured: !url.is_empty(),
        }
    }
    pub fn enabled(&self) -> bool {
        self.configured
    }

    pub async fn query<T: FromRedisValue>(&self, cmd: &mut Cmd) -> Option<T> {
        let client = self.client.as_ref()?;
        let mut connection = self.connection.lock().await;
        let result = tokio::time::timeout(Duration::from_millis(750), async {
            if connection.is_none() {
                *connection = Some(client.get_multiplexed_async_connection().await?);
            }
            cmd.query_async(connection.as_mut().expect("Redis connection established"))
                .await
        })
        .await;
        match result {
            Ok(Ok(value)) => Some(value),
            _ => {
                *connection = None;
                None
            }
        }
    }
}

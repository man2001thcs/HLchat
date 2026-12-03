use crate::core::{RATE, Result};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Limits(Mutex<HashMap<String, Bucket>>);
struct Bucket {
    expiry: Instant,
    count: u32,
}
pub struct Reservation {
    key: String,
    expiry: Instant,
}

impl Limits {
    pub fn reserve(&self, key: String, seconds: u64, limit: u32) -> Result<Reservation> {
        let now = Instant::now();
        let mut buckets = self.0.lock().expect("rate limit mutex");
        if buckets.len() >= 4096 {
            buckets.retain(|_, bucket| bucket.expiry > now);
        }
        if buckets.len() >= 16_384 && !buckets.contains_key(&key) {
            return Err(RATE);
        }
        let bucket = buckets.entry(key.clone()).or_insert(Bucket {
            expiry: now,
            count: 0,
        });
        if bucket.expiry <= now {
            *bucket = Bucket {
                expiry: now + Duration::from_secs(seconds),
                count: 0,
            };
        }
        if bucket.count >= limit {
            return Err(RATE);
        }
        bucket.count += 1;
        Ok(Reservation {
            key,
            expiry: bucket.expiry,
        })
    }
    pub fn release(&self, reservation: Reservation) {
        let mut buckets = self.0.lock().expect("rate limit mutex");
        if let Some(bucket) = buckets.get_mut(&reservation.key)
            && bucket.expiry == reservation.expiry
        {
            bucket.count -= 1;
            if bucket.count == 0 {
                buckets.remove(&reservation.key);
            }
        }
    }
}

pub enum Attempt {
    Local(Reservation),
    #[cfg(feature = "redis")]
    Remote {
        key: String,
        window: String,
    },
}
#[cfg(feature = "redis")]
const RESERVE: &str = "
    local state = redis.call('HMGET', KEYS[1], 'window', 'count')
    if state[2] and tonumber(state[2]) >= tonumber(ARGV[3]) then return false end
    if not state[1] then
      redis.call('HSET', KEYS[1], 'window', ARGV[1], 'count', 1)
      redis.call('PEXPIRE', KEYS[1], ARGV[2])
      return ARGV[1]
    end
    redis.call('HINCRBY', KEYS[1], 'count', 1)
    return state[1]";
#[cfg(feature = "redis")]
const RELEASE: &str = "
    if redis.call('HGET', KEYS[1], 'window') == ARGV[1] then
      local remaining = redis.call('HINCRBY', KEYS[1], 'count', -1)
      if remaining == 0 then redis.call('DEL', KEYS[1]) end
    end";
pub async fn reserve(app: &crate::State, key: String, seconds: u64, limit: u32) -> Result<Attempt> {
    #[cfg(feature = "redis")]
    if let Some(result) = app
        .redis
        .query::<Option<String>>(
            redis::cmd("EVAL")
                .arg(RESERVE)
                .arg(1)
                .arg(&key)
                .arg(crate::core::id())
                .arg(seconds * 1000)
                .arg(limit),
        )
        .await
    {
        return result
            .map(|window| Attempt::Remote { key, window })
            .ok_or(RATE);
    }
    app.limits.reserve(key, seconds, limit).map(Attempt::Local)
}
pub async fn release(app: &crate::State, attempt: Attempt) {
    match attempt {
        Attempt::Local(reservation) => app.limits.release(reservation),
        #[cfg(feature = "redis")]
        Attempt::Remote { key, window } => {
            let _ = app
                .redis
                .query::<()>(redis::cmd("EVAL").arg(RELEASE).arg(1).arg(key).arg(window))
                .await;
        }
    }
}
pub async fn typing(app: &crate::State, key: String) -> Result<()> {
    #[cfg(feature = "redis")]
    if app.redis.enabled() {
        return match app
            .redis
            .query::<Option<String>>(
                redis::cmd("SET")
                    .arg(format!("npc:{key}"))
                    .arg("1")
                    .arg("PX")
                    .arg(3000)
                    .arg("NX"),
            )
            .await
        {
            Some(Some(_)) => Ok(()),
            Some(None) => Err(RATE),
            None => Err(crate::core::INTERNAL),
        };
    }
    app.limits.reserve(key, 3, 1)?;
    Ok(())
}

pub async fn job_lock(app: &crate::State, name: &str, seconds: u64) -> bool {
    let key = format!("npc:lock:{name}");
    #[cfg(feature = "redis")]
    if app.redis.enabled() {
        return app
            .redis
            .query::<Option<String>>(
                redis::cmd("SET")
                    .arg(&key)
                    .arg(&app.redis.origin)
                    .arg("PX")
                    .arg(seconds * 1000)
                    .arg("NX"),
            )
            .await
            .is_some_and(|value| value.is_some());
    }
    app.limits.reserve(key, seconds, 1).is_ok()
}

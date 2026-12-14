//! Framed transports: TCP with u16 BE length prefix; WebSocket with one binary message per
//! Noise message (spec §4.1).
use crate::{NetError, DIAL_TIMEOUT};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::WebSocketStream;

/// Maximum Noise message size.
pub const MAX_FRAME: usize = 65535;

type WsSplitRead = futures_util::stream::SplitStream<WebSocketStream<TcpStream>>;
type WsSplitWrite = futures_util::stream::SplitSink<WebSocketStream<TcpStream>, WsMsg>;

#[derive(Debug)]
pub enum FrameReader {
    Tcp(OwnedReadHalf),
    Ws(WsSplitRead),
}

#[derive(Debug)]
pub enum FrameWriter {
    Tcp(OwnedWriteHalf),
    Ws(WsSplitWrite),
}

impl FrameReader {
    /// Receive one frame (≤ 65535 bytes).
    pub async fn recv(&mut self) -> Result<Vec<u8>, NetError> {
        match self {
            FrameReader::Tcp(r) => {
                let mut len = [0u8; 2];
                r.read_exact(&mut len).await.map_err(eof)?;
                let n = u16::from_be_bytes(len) as usize;
                let mut buf = vec![0u8; n];
                r.read_exact(&mut buf).await.map_err(eof)?;
                Ok(buf)
            }
            FrameReader::Ws(r) => loop {
                match r.next().await {
                    None => return Err(NetError::Closed),
                    Some(Err(e)) => return Err(NetError::Ws(e.to_string())),
                    Some(Ok(WsMsg::Binary(b))) => {
                        if b.len() > MAX_FRAME {
                            return Err(NetError::TooLarge);
                        }
                        return Ok(b.to_vec());
                    }
                    Some(Ok(WsMsg::Ping(_) | WsMsg::Pong(_) | WsMsg::Frame(_))) => continue,
                    Some(Ok(WsMsg::Close(_))) => return Err(NetError::Closed),
                    Some(Ok(WsMsg::Text(_))) => {
                        return Err(NetError::Protocol("text websocket message".into()))
                    }
                }
            },
        }
    }
}

fn eof(e: std::io::Error) -> NetError {
    if e.kind() == std::io::ErrorKind::UnexpectedEof {
        NetError::Closed
    } else {
        NetError::Io(e)
    }
}

impl FrameWriter {
    pub async fn send(&mut self, frame: &[u8]) -> Result<(), NetError> {
        if frame.len() > MAX_FRAME {
            return Err(NetError::TooLarge);
        }
        match self {
            FrameWriter::Tcp(w) => {
                let mut buf = Vec::with_capacity(frame.len() + 2);
                buf.extend_from_slice(&(frame.len() as u16).to_be_bytes());
                buf.extend_from_slice(frame);
                w.write_all(&buf).await?;
                Ok(())
            }
            FrameWriter::Ws(w) => w
                .send(WsMsg::Binary(frame.to_vec().into()))
                .await
                .map_err(|e| NetError::Ws(e.to_string())),
        }
    }

    pub async fn close(&mut self) {
        match self {
            FrameWriter::Tcp(w) => {
                let _ = w.shutdown().await;
            }
            FrameWriter::Ws(w) => {
                let _ = w.close().await;
            }
        }
    }
}

/// Parsed transport address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Addr {
    Tcp(String),
    /// host:port and path
    Ws(String, String),
}

/// Parse `tcp://host:port`, `ws://host:port[/path]`, or bare `host:port` (TCP).
pub fn parse_addr(s: &str) -> Result<Addr, NetError> {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix("tcp://") {
        return Ok(Addr::Tcp(rest.trim_end_matches('/').to_owned()));
    }
    if let Some(rest) = s.strip_prefix("ws://") {
        let (hp, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        return Ok(Addr::Ws(hp.to_owned(), path.to_owned()));
    }
    if s.starts_with("wss://") {
        return Err(NetError::BadAddr(
            "wss:// is not supported by the native transport (see docs/architecture/networking.md)"
                .into(),
        ));
    }
    if s.contains("://") || !s.contains(':') {
        return Err(NetError::BadAddr(s.to_owned()));
    }
    Ok(Addr::Tcp(s.to_owned()))
}

pub(crate) fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME + 64))
        .max_frame_size(Some(MAX_FRAME + 64))
}

/// Connect a framed transport.
pub(crate) async fn connect(addr: &Addr) -> Result<(FrameReader, FrameWriter, String), NetError> {
    let hp = match addr {
        Addr::Tcp(hp) | Addr::Ws(hp, _) => hp.clone(),
    };
    let stream = tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect(&hp))
        .await
        .map_err(|_| NetError::Timeout)??;
    stream.set_nodelay(true)?;
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or(hp.clone());
    match addr {
        Addr::Tcp(_) => {
            let (r, w) = stream.into_split();
            Ok((
                FrameReader::Tcp(r),
                FrameWriter::Tcp(w),
                format!("tcp://{peer}"),
            ))
        }
        Addr::Ws(hp, path) => {
            let url = format!("ws://{hp}{path}");
            let (ws, _) = tokio::time::timeout(
                DIAL_TIMEOUT,
                tokio_tungstenite::client_async_with_config(
                    url.as_str(),
                    stream,
                    Some(ws_config()),
                ),
            )
            .await
            .map_err(|_| NetError::Timeout)?
            .map_err(|e| NetError::Ws(e.to_string()))?;
            let (w, r) = ws.split();
            Ok((
                FrameReader::Ws(r),
                FrameWriter::Ws(w),
                format!("ws://{peer}"),
            ))
        }
    }
}

/// Wrap an accepted TCP stream (optionally upgrading to WebSocket).
pub(crate) async fn from_accepted(
    stream: TcpStream,
    websocket: bool,
) -> Result<(FrameReader, FrameWriter, String), NetError> {
    stream.set_nodelay(true)?;
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_default();
    if websocket {
        let ws = tokio::time::timeout(
            DIAL_TIMEOUT,
            tokio_tungstenite::accept_async_with_config(stream, Some(ws_config())),
        )
        .await
        .map_err(|_| NetError::Timeout)?
        .map_err(|e| NetError::Ws(e.to_string()))?;
        let (w, r) = ws.split();
        Ok((
            FrameReader::Ws(r),
            FrameWriter::Ws(w),
            format!("ws://{peer}"),
        ))
    } else {
        let (r, w) = stream.into_split();
        Ok((
            FrameReader::Tcp(r),
            FrameWriter::Tcp(w),
            format!("tcp://{peer}"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addrs() {
        assert_eq!(
            parse_addr("tcp://1.2.3.4:5").unwrap(),
            Addr::Tcp("1.2.3.4:5".into())
        );
        assert_eq!(
            parse_addr("1.2.3.4:5").unwrap(),
            Addr::Tcp("1.2.3.4:5".into())
        );
        assert_eq!(
            parse_addr("ws://h:1").unwrap(),
            Addr::Ws("h:1".into(), "/".into())
        );
        assert_eq!(
            parse_addr("ws://h:1/x").unwrap(),
            Addr::Ws("h:1".into(), "/x".into())
        );
        assert!(parse_addr("wss://h:1").is_err());
        assert!(parse_addr("http://h:1").is_err());
        assert!(parse_addr("nohost").is_err());
    }
}

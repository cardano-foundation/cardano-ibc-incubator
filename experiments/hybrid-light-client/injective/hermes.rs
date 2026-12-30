// Build as an example of the repository's pinned ibc-relayer crate.
// Keep discovery separate from encoding a message for a known client.
use ibc_proto::google::protobuf::Any;
use ibc_proto::ibc::core::channel::v1 as raw;
use ibc_proto::ibc::lightclients::wasm::v1::ClientMessage;
use ibc_relayer::client_state::AnyClientState;
use ibc_relayer_types::core::ics02_client::msgs::update_client::MsgUpdateClient;
use ibc_relayer_types::core::ics04_channel::msgs::{
    acknowledgement::MsgAcknowledgement, recv_packet::MsgRecvPacket,
};
use ibc_relayer_types::tx_msg::Msg;
use prost::Message;
use std::io::{self, Read, Write};

fn main() {
    let mut data = vec![];
    io::stdin().read_to_end(&mut data).unwrap();
    let mut args = std::env::args().skip(1);
    let msg = match args.next().as_deref() {
        Some("discover") => {
            let raw = Any::decode(data.as_slice()).unwrap();
            let url = raw.type_url.clone();
            match AnyClientState::try_from(raw) {
                Ok(_) => println!("{url} accepted"),
                Err(e) => println!("{url} rejected: {e}"),
            }
            return;
        }
        Some("recv") => {
            MsgRecvPacket::try_from(raw::MsgRecvPacket::decode(data.as_slice()).unwrap())
                .unwrap()
                .to_any()
        }
        Some("ack") => {
            MsgAcknowledgement::try_from(raw::MsgAcknowledgement::decode(data.as_slice()).unwrap())
                .unwrap()
                .to_any()
        }
        Some("update") => {
            let header = Any {
                type_url: "/ibc.lightclients.wasm.v1.ClientMessage".into(),
                value: ClientMessage { data }.encode_to_vec(),
            };
            MsgUpdateClient::new(
                args.next().unwrap().parse().unwrap(),
                header,
                args.next().unwrap().parse().unwrap(),
            )
            .to_any()
        }
        _ => panic!("expected discover, recv, ack or update CLIENT SIGNER"),
    };
    io::stdout().write_all(&msg.value).unwrap();
}

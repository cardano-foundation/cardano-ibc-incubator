use std::path::Path;

use crate::{start::OptionalChainId, DemoType};

mod token_transfer;

/// Dispatches execution to the selected demo.
pub async fn run_demo(
    use_case: DemoType,
    chain: Option<OptionalChainId>,
    network: Option<&str>,
    project_root_path: &Path,
) -> Result<(), String> {
    match use_case {
        DemoType::TokenTransfer => {
            token_transfer::run_token_transfer_demo(project_root_path, chain, network).await
        }
    }
}

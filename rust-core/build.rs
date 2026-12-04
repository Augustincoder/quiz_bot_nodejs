extern crate napi_build;

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    // On Windows GNU without an explicit LIBNODE_PATH, napi-sys uses dynamic libloading
    // from the host node.exe process, so we don't need link-time libnode.dll.
    if target_os == "windows" && target_env == "gnu" && std::env::var_os("LIBNODE_PATH").is_none() {
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_threads)");
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_no_heap_sync)");
        return;
    }

    napi_build::setup();
}

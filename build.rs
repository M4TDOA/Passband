fn main() {
    // The mixer core, built by mic/build.sh. The same code runs in the mic plugin.
    let win = std::env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows";
    let root = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    println!("cargo:rustc-link-search=native={root}/mic/out/{}", if win { "libwin" } else { "lib" });
    println!("cargo:rustc-link-lib=static=pbmic");
    if !win { println!("cargo:rustc-link-lib=m"); }
    println!("cargo:rerun-if-changed=mic/out");
    tauri_build::build()
}

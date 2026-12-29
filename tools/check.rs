// Developer check, not shipped: exercises registry, device and config code against a real or fake install.
#[path = "../src/apo.rs"] mod apo;
#[path = "../src/win.rs"] mod win;
fn main() {
    win::com();
    println!("devices {}", serde_json::to_string_pretty(&win::devices()).unwrap());
    println!("selector {:?}", win::selector());
    let d = win::config_dir().expect("no APO");
    apo::connect(&d).unwrap();
    apo::write_ours(&d, "Device: test\r\n").unwrap();
    let h = apo::inspect(&d).unwrap();
    println!("connected {} others {}", h.connected, h.others);
    if let Some(g) = win::devices().first() { println!("meter {:?}", win::Meter::open(&g.guid).and_then(|m| m.peak())); }
}

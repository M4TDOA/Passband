// Developer check, not shipped: tune <noise.f32> <voice.f32> <rate>
#[path = "../src/tune.rs"] mod tune;
fn read(p: &str) -> Vec<f32> { std::fs::read(p).unwrap().chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect() }
fn main() {
    let a: Vec<String> = std::env::args().collect();
    match tune::tune(&read(&a[1]), &read(&a[2]), a[3].parse().unwrap()) { Ok(t) => println!("{}", serde_json::to_string(&t).unwrap()), Err(e) => println!("{{\"error\":{:?}}}", e) }
}

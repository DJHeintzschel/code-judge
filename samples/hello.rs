//! A tiny example crate used to try out Code Judge.

/// Returns the greeting for `name`.
fn greet(name: &str) -> String {
    format!("Hello, {name}!")
}

/// Counts the vowels in `text`.
fn count_vowels(text: &str) -> usize {
    text.chars().filter(|c| "aeiouAEIOU".contains(*c)).count()
}

/* Lifetimes look like char literals, /* nested */ comments are allowed. */
fn longest<'a>(a: &'a str, b: &'a str) -> &'a str {
    if a.len() >= b.len() { a } else { b }
}

fn main() {
    let raw = r#"not a // comment"#;
    let quote = '"';
    println!("{}", greet("world"));
    println!("{} {}", count_vowels(raw), quote);
    println!("{}", longest("left", "right"));
}

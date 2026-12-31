//! Python's `ipaddress.ip_network(text, strict=False)`, as far as how wide a network is.

use std::net::{Ipv4Addr, Ipv6Addr};

fn digits(text: &str) -> Option<u32> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let text = text.trim_start_matches('0');
    if text.is_empty() {
        return Some(0);
    }
    text.parse().ok()
}

/// A netmask (ones, then zeros) or a hostmask (zeros, then ones).
fn mask(text: &str) -> Option<u32> {
    let bits = u32::from(text.parse::<Ipv4Addr>().ok()?);
    let netmask = |bits: u32| {
        (bits.leading_ones() + bits.trailing_zeros() >= 32).then(|| bits.leading_ones())
    };
    netmask(bits).or_else(|| netmask(!bits))
}

/// The prefix length, or `None` where Python raises.
pub fn prefix(text: &str) -> Option<u32> {
    let mut parts = text.split('/');
    let (address, width) = (parts.next()?, parts.next());
    if parts.next().is_some() {
        return None;
    }
    if address.parse::<Ipv4Addr>().is_ok() {
        return match width {
            None => Some(32),
            Some(width) => match digits(width) {
                Some(width) if width <= 32 => Some(width),
                _ => mask(width),
            },
        };
    }
    // An IPv6 address may name a zone.
    let (address, zone) = match address.split_once('%') {
        Some((address, zone)) => (address, Some(zone)),
        None => (address, None),
    };
    if zone.is_some_and(|z| z.is_empty() || z.contains('%')) {
        return None;
    }
    address.parse::<Ipv6Addr>().ok()?;
    match width {
        None => Some(128),
        Some(width) => digits(width).filter(|w| *w <= 128),
    }
}

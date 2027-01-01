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

/// A network, its host bits cleared.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Network {
    v6: bool,
    base: u128,
    prefix: u32,
}

impl Network {
    pub fn parse(text: &str) -> Option<Network> {
        let prefix = prefix(text)?;
        let address = text.split('/').next()?;
        let (v6, base) = match address.parse::<Ipv4Addr>() {
            Ok(v4) => (false, u128::from(u32::from(v4))),
            // A zone names an interface, not another range of addresses.
            Err(_) => {
                let address = address.split('%').next()?;
                (true, u128::from(address.parse::<Ipv6Addr>().ok()?))
            }
        };
        Some(
            Network {
                v6,
                base: 0,
                prefix,
            }
            .at(base),
        )
    }

    fn width(&self) -> u32 {
        if self.v6 { 128 } else { 32 }
    }

    /// The network of this size that holds an address.
    fn at(self, address: u128) -> Network {
        let shift = self.width() - self.prefix;
        let base = address.checked_shr(shift).unwrap_or(0).checked_shl(shift);
        Network {
            base: base.unwrap_or(0),
            ..self
        }
    }

    pub fn subnet_of(&self, other: &Network) -> bool {
        self.v6 == other.v6 && self.prefix >= other.prefix && other.at(self.base) == *other
    }

    pub fn overlaps(&self, other: &Network) -> bool {
        self.subnet_of(other) || other.subnet_of(self)
    }

    /// What is left when a subnet of this network is taken out of it.
    pub fn exclude(&self, out: &Network) -> Vec<Network> {
        let (mut left, mut rest) = (Vec::new(), *self);
        while rest != *out && rest.prefix < out.prefix {
            let low = Network {
                prefix: rest.prefix + 1,
                ..rest
            };
            let high = Network {
                base: low.base | 1 << (low.width() - low.prefix),
                ..low
            };
            let (keep, go) = match out.subnet_of(&low) {
                true => (high, low),
                false => (low, high),
            };
            left.push(keep);
            rest = go;
        }
        left
    }
}

/// The fewest networks that cover the same addresses, in order.
pub fn collapse(mut networks: Vec<Network>) -> Vec<Network> {
    networks.sort();
    let mut made: Vec<Network> = Vec::new();
    for mut next in networks {
        while let Some(last) = made.last().copied() {
            if next.subnet_of(&last) {
                next = last;
                made.pop();
                continue;
            }
            // Two halves of one network are that network.
            let over = Network {
                prefix: last.prefix.saturating_sub(1),
                ..last
            };
            if last.prefix == 0 || last.prefix != next.prefix || last.v6 != next.v6 {
                break;
            }
            if over.at(last.base) != over.at(next.base) {
                break;
            }
            next = over.at(last.base);
            made.pop();
        }
        made.push(next);
    }
    made
}

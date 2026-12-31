//! `tools/tied.py`: which resources of a plan another resource's argument names, from the
//! references its configuration writes.

use super::refs::{
    Configuration, agrees, block_named, by_instance, fits, key_of, picked, unindexed,
};
use std::collections::HashSet;

/// The instances of these kinds that the argument of the resource at `address` refers to: empty
/// when it refers to none, `None` when it names a block of several and which instance cannot be
/// told.
pub fn referred<'a>(
    configuration: &Configuration,
    instances: &[&'a str],
    address: &str,
    argument: &str,
    kinds: &[&str],
) -> Option<Vec<&'a str>> {
    let entry = configuration.get(&unindexed(address));
    let prefix = entry.map_or("", |e| e.prefix.as_str());
    let named = entry.map(|e| &e.named);
    let own: &[String] = named
        .and_then(|n| n.get(argument))
        .map_or(&[], Vec::as_slice);
    let mut written = own.to_vec();
    if written.iter().any(|r| r.starts_with("each.value"))
        && let Some(looped) = named.and_then(|n| n.get("(for_each_expression)"))
    {
        written.extend(looped.iter().cloned());
    }
    let mut seen = HashSet::new();
    let blocks: Vec<String> = written
        .iter()
        .map(|r| block_named(prefix, r))
        .filter(|b| seen.insert(b.clone()))
        .filter(|b| {
            configuration
                .get(b)
                .is_some_and(|e| kinds.contains(&e.kind.as_str()))
        })
        .collect();
    let mut found: Vec<&'a str> = Vec::new();
    for block in &blocks {
        let mut some: Vec<&'a str> = instances
            .iter()
            .copied()
            .filter(|a| unindexed(a) == *block && agrees(address, a))
            .collect();
        let followed: Vec<&String> = written
            .iter()
            .filter(|r| r.starts_with('@') && block_named(prefix, r) == *block)
            .collect();
        if !followed.is_empty() {
            some.retain(|a| followed.iter().any(|r| fits(address, a, r)));
        }
        let keys = picked(&written, block);
        if !keys.is_empty() {
            some.retain(|a| key_of(a).is_some_and(|k| keys.contains(&k)));
        } else if some.len() > 1 {
            // A key the module call passes in is not this resource's own, so it does not say
            // which instance. Nor is `b[each.value.x]`, which picks by something the loop holds.
            let passed = written
                .iter()
                .any(|r| r.starts_with("@each.") || r.starts_with("@count."))
                || own.iter().any(|r| r.starts_with("each.value."))
                    && own.iter().any(|r| block_named(prefix, r) == *block);
            if passed || !written.iter().any(|r| by_instance(r)) {
                return None;
            }
            some.retain(|a| key_of(a) == key_of(address));
            if some.is_empty() {
                return None;
            }
        }
        found.extend(some);
    }
    let mut seen = HashSet::new();
    found.retain(|a| seen.insert(*a));
    Some(found)
}

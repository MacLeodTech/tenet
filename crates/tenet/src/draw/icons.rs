//! The drawings in the corner of a box: tenet's own, and those of the CALM icon packs, which come from
//! architecture-as-code by FINOS under the Apache License 2.0 (see NOTICE beside this file).
//! Made from `tenet/src/shapes.mjs` and `tenet/vendor/calm-diagram.mjs`.

/// tenet's own, by kind.
pub fn own(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "person" => {
            r#"<circle cx="8" cy="5" r="2.8"/><path d="M2.8 14c0-3 2.3-5 5.2-5s5.2 2 5.2 5"/>"#
        }
        "webapp" => {
            r#"<rect x="1.5" y="3" width="13" height="10" rx="1.5"/><path d="M1.5 6h13M3.5 4.5h.1M5.5 4.5h.1"/>"#
        }
        "service" => {
            r#"<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4M3.6 3.6l1.7 1.7M10.7 10.7l1.7 1.7M3.6 12.4l1.7-1.7M10.7 5.3l1.7-1.7"/>"#
        }
        "function" => r#"<path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z"/>"#,
        "database" => {
            r#"<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>"#
        }
        "cache" => {
            r#"<ellipse cx="7" cy="5" rx="4.5" ry="2"/><path d="M2.5 5v6c0 1.1 2 2 4.5 2M11.5 5v1.5M12 7.5l-3 4h2.5l-1 3 3.5-4.5h-2.5z"/>"#
        }
        "storage" => r#"<path d="M2 4h4l1.5 2H14v7H2z"/>"#,
        "gateway" => r#"<path d="M2 8h12M10 4l4 4-4 4M5 3v10"/>"#,
        "directory" => {
            r#"<rect x="3" y="2" width="10" height="12" rx="1"/><circle cx="8" cy="6.5" r="1.8"/><path d="M5.5 12c0-1.7 1.1-2.5 2.5-2.5s2.5.8 2.5 2.5"/>"#
        }
        "data" => r#"<path d="M4 2h6l3 3v9H4zM10 2v3h3M6 8h5M6 11h5"/>"#,
        "network" => {
            r#"<circle cx="8" cy="3.5" r="1.8"/><circle cx="3.5" cy="12" r="1.8"/><circle cx="12.5" cy="12" r="1.8"/><path d="M7.2 5.1l-2.9 5.3M8.8 5.1l2.9 5.3M5.3 12h5.4"/>"#
        }
        "router" => {
            r#"<circle cx="8" cy="8" r="6.2"/><path d="M3.5 8h9M5.5 6l-2 2 2 2M10.5 6l2 2-2 2"/>"#
        }
        "switch" => {
            r#"<rect x="1.5" y="4" width="13" height="8" rx="1"/><path d="M4 6.8h8M10.5 5.6L12 6.8M4 9.2h8M5.5 10.4L4 9.2"/>"#
        }
        "firewall" => r#"<path d="M2 3h12v10H2zM2 6.3h12M2 9.7h12M6 3v3.3M10 6.3v3.4M6 9.7V13"/>"#,
        "identity" => {
            r#"<circle cx="5.5" cy="8" r="3.2"/><path d="M8.7 8H15M12.5 8v2.5M14.5 8v2"/>"#
        }
        "registry" => r#"<path d="M8 1.5l6 3v7l-6 3-6-3v-7zM2 4.5l6 3 6-3M8 7.5v7"/>"#,
        "dns" => {
            r#"<circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4M8 1.8c-4 3.5-4 9 0 12.4M8 1.8c4 3.5 4 9 0 12.4"/>"#
        }
        "vpn" => {
            r#"<path d="M8 1.5l5.5 2v4c0 3.5-2.3 5.8-5.5 7-3.2-1.2-5.5-3.5-5.5-7v-4zM5.8 8h4.4v3H5.8zM6.5 8V6.8a1.5 1.5 0 0 1 3 0V8"/>"#
        }
        "job" => r#"<circle cx="8" cy="8" r="6.2"/><path d="M8 4.5V8l2.5 2"/>"#,
        "system" => {
            r#"<rect x="2" y="2" width="12" height="12" rx="2"/><rect x="5" y="5" width="6" height="6"/>"#
        }
        _ => return None,
    })
}

const P0: &str = r#"<path d="M2 13L6 3l2.5 5L11 3l3 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 9.5h5" stroke-linecap="round"/>"#;
const P1: &str = r#"<rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M1 6h2M1 10h2M13 6h2M13 10h2M6 1v2M10 1v2M6 13v2M10 13v2" stroke-linecap="round"/>"#;
const P2: &str = r#"<rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/>"#;
const P3: &str = r#"<polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.5"/><path d="M8 2v3.5M8 10.5V14M2 5.5l3 2M11 8.5l3 2M14 5.5l-3 2M5 8.5l-3 2"/>"#;
const P4: &str = r#"<rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M6 6h4M6 8h4M6 10h2" stroke-linecap="round"/><circle cx="12" cy="4" r="1.5" fill="currentColor" stroke="none"/>"#;
const P5: &str = r#"<path d="M8 2L14 5v6L8 14L2 11V5L8 2Z" stroke-linejoin="round"/><ellipse cx="8" cy="5" rx="3" ry="1.2"/><path d="M5 5v6M11 5v6" stroke-linecap="round"/>"#;
const P6: &str = r#"<path d="M2 6h12v4H2z" rx="1"/><path d="M5 6V4M8 6V4M11 6V4M5 10v2M8 10v2M11 10v2" stroke-linecap="round"/><path d="M2 8h12" stroke-linecap="round"/>"#;
const P7: &str = r#"<ellipse cx="8" cy="4" rx="5" ry="1.8"/><path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4"/><path d="M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8"/>"#;
const P8: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/>"#;
const P9: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/><path d="M6 6.5l1.5 1.5L10 5.5" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P10: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M6 8l1.5 1.5L11 7" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P11: &str = r#"<ellipse cx="8" cy="4.5" rx="5" ry="2"/><path d="M3 4.5v7c0 1.1 2.24 2 5 2s5-.9 5-2v-7"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/><path d="M6 6h4" stroke-linecap="round"/>"#;
const P12: &str = r#"<rect x="2" y="2" width="12" height="12" rx="2"/>"#;
const P13: &str = r#"<rect x="2" y="2" width="12" height="12" rx="1.5" stroke-dasharray="3 1.5"/><path d="M2 6h12M2 10h12" stroke-dasharray="2 1.5"/>"#;
const P14: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11M2.5 8h11" stroke-linecap="round"/><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round" opacity="0.4"/>"#;
const P15: &str = r#"<rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 8h3l-1.5-2M8 8l1.5 2H6" stroke-linecap="round" stroke-linejoin="round"/><path d="M11 6v4" stroke-linecap="round"/>"#;
const P16: &str = r#"<rect x="2" y="2" width="12" height="12" rx="1.5"/><path d="M2 5.5h12M2 9h12M6 5.5v8.5" stroke-linecap="round"/>"#;
const P17: &str = r#"<circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.5" ry="6"/><path d="M2 8h12M3 5h10M3 11h10" stroke-linecap="round"/>"#;
const P18: &str = r#"<circle cx="8" cy="8" r="6"/><path d="M5 3.5Q8 6 8 8t-3 4.5M11 3.5Q8 6 8 8t3 4.5" stroke-linecap="round"/><path d="M2 8h12" stroke-linecap="round"/>"#;
const P19: &str = r#"<circle cx="8" cy="8" r="2.5"/><path d="M1 8h4.5M10.5 8H15"/><path d="M8 1v4.5M8 10.5V15"/><path d="M3 3l3.2 3.2M9.8 9.8l3.2 3.2M3 13l3.2-3.2M9.8 6.2L13 3" stroke-linecap="round"/>"#;
const P20: &str = r#"<rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6M3 8v0M13 8v0" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/>"#;
const P21: &str = r#"<circle cx="8" cy="5" r="2.5"/><path d="M3 14c0-3 2.2-5 5-5s5 2 5 5" stroke-linecap="round"/><path d="M8 9v3M6.5 11.5h3" stroke-linecap="round"/>"#;
const P22: &str = r#"<circle cx="8" cy="5.5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4"/><circle cx="3" cy="5.5" r="1.5"/><path d="M1 11.5c0-1.5 1-2.5 2-2.5"/><circle cx="13" cy="5.5" r="1.5"/><path d="M15 11.5c0-1.5-1-2.5-2-2.5"/>"#;
const P23: &str = r#"<path d="M8 2L14 4.5V9C14 12 11.5 14.5 8 15 4.5 14.5 2 12 2 9V4.5L8 2Z" stroke-linejoin="round"/><path d="M5.5 8l2 2 3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P24: &str = r#"<circle cx="6" cy="7" r="3"/><path d="M8.5 9.5l5 5" stroke-linecap="round"/><path d="M11 12l1.5-1.5M13 10.5l1-1" stroke-linecap="round"/>"#;
const P25: &str = r#"<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/><circle cx="8" cy="10.5" r="1.2"/><path d="M8 11.7v1.3" stroke-linecap="round"/>"#;
const P26: &str = r#"<rect x="1" y="4" width="14" height="8" rx="1.5"/><path d="M4 8h2M7 8h2M10 8h2" stroke-linecap="round"/><path d="M13 4V3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v1"/>"#;
const P27: &str = r#"<circle cx="8" cy="8" r="3"/><path d="M8 5V2M11 6l2-2M12 9l2 1M8 11v3M5 10l-2 2M4 7L2 6" stroke-linecap="round"/>"#;
const P28: &str =
    r#"<path d="M2 8h3l2-4 2 8 2-4h3" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P29: &str = r#"<rect x="2" y="2" width="5" height="3" rx="0.8"/><rect x="9" y="6" width="5" height="3" rx="0.8"/><rect x="2" y="10" width="5" height="3" rx="0.8"/><path d="M4.5 5l4.5 1M11.5 9l-4.5 1" stroke-linecap="round"/>"#;
const P30: &str = r#"<path d="M2 4l4 4-4 4M6 8h8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="14" cy="8" r="1.5"/>"#;
const P31: &str = r#"<circle cx="4" cy="8" r="2"/><circle cx="12" cy="8" r="2"/><path d="M6 8h4"/><path d="M4 6V3M4 11v3M12 6V3M12 11v3" stroke-linecap="round"/>"#;
const P32: &str = r#"<rect x="2" y="5" width="12" height="7" rx="1.5"/><path d="M5 5V3.5a3 3 0 0 1 6 0V5"/><circle cx="8" cy="8.5" r="1.5"/>"#;
const P33: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l3 1.5" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P34: &str = r#"<path d="M4 8l4-5 4 5-4 5-4-5Z" stroke-linejoin="round"/><path d="M8 3v10" stroke-linecap="round"/>"#;
const P35: &str = r#"<path d="M4 13L7 3l2.5 5L12 3l-1 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.5 9.5h5" stroke-linecap="round"/>"#;
const P36: &str = r#"<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5l3.5 3.5" stroke-linecap="round" stroke-width="1.8"/><path d="M5 7h4M7 5v4" stroke-linecap="round"/>"#;
const P37: &str =
    r#"<path d="M4 2h8v12H4Z" rx="1"/><path d="M6 5h4M6 7.5h4M6 10h3" stroke-linecap="round"/>"#;
const P38: &str = r#"<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2"/><path d="M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3" stroke-linecap="round"/>"#;
const P39: &str = r#"<path d="M8 2L14 4.5V9C14 12 11.5 14.5 8 15 4.5 14.5 2 12 2 9V4.5L8 2Z" stroke-linejoin="round"/><path d="M5.5 8.5l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P40: &str = r#"<rect x="2" y="5" width="12" height="7" rx="1.5"/><path d="M5 5V3.5a3 3 0 0 1 6 0V5"/><circle cx="8" cy="8.5" r="1.5"/><path d="M5 8.5h1.5M10.5 8.5H12" stroke-linecap="round"/>"#;
const P41: &str = r#"<path d="M3 13L6 3l2.5 5L11 3l-1 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 9.5h6" stroke-linecap="round"/>"#;
const P42: &str = r#"<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 7h12"/><path d="M5 5h0.1M7 5h0.1M9 5h0.1" stroke-linecap="round" stroke-width="1.5"/>"#;
const P43: &str = r#"<polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5" stroke-linejoin="round"/><circle cx="8" cy="8" r="2"/>"#;
const P44: &str = r#"<circle cx="8" cy="8" r="5.5"/><ellipse cx="8" cy="8" rx="2.5" ry="5.5"/><path d="M2.5 8h11" stroke-linecap="round"/>"#;
const P45: &str = r#"<path d="M8 2L14 5v6L8 14L2 11V5L8 2Z" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.5"/>"#;
const P46: &str = r#"<path d="M1 8h7M4 5l4 3-4 3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="8" r="5.5"/>"#;
const P47: &str = r#"<rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/>"#;
const P48: &str = r#"<rect x="3" y="7.5" width="10" height="6.5" rx="1.5"/><path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2"/><circle cx="8" cy="10.5" r="1.2"/><path d="M8 11.7v1.3" stroke-linecap="round"/>"#;
const P49: &str = r#"<circle cx="8" cy="5.5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><circle cx="3" cy="5.5" r="1.5"/><path d="M1 11.5c0-1.5 1-2.5 2-2.5"/>"#;
const P50: &str = r#"<rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 7h2M9 7h2M5 9.5h6" stroke-linecap="round"/><path d="M8 4V2.5" stroke-linecap="round"/>"#;
const P51: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M5.5 8.5l1 1 2.5-3" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P52: &str = r#"<ellipse cx="8" cy="8" rx="5.5" ry="4"/><circle cx="8" cy="8" r="2"/>"#;
const P53: &str = r#"<rect x="2" y="5" width="5" height="4" rx="1"/><rect x="9" y="5" width="5" height="4" rx="1"/><path d="M7 7h2" stroke-linecap="round"/><path d="M4.5 3v2M11.5 3v2M4.5 9v2M11.5 9v2" stroke-linecap="round"/>"#;
const P54: &str = r#"<rect x="3" y="3" width="4" height="4" rx="1"/><rect x="9" y="3" width="4" height="4" rx="1"/><rect x="3" y="9" width="4" height="4" rx="1"/><rect x="9" y="9" width="4" height="4" rx="1"/><path d="M7 5h2M5 7v2M9 7v2M7 11h2" stroke-linecap="round"/>"#;
const P55: &str =
    r#"<ellipse cx="8" cy="8" rx="5.5" ry="4"/><path d="M5 8h6M8 5v6" stroke-linecap="round"/>"#;
const P56: &str = r#"<rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 8l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P57: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l2.5 1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M2 4l1.5 1.5" stroke-linecap="round"/>"#;
const P58: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 4v8M5 5.5l6 5M11 5.5l-6 5" stroke-linecap="round"/>"#;
const P59: &str = r#"<path d="M1 8h7M4 5l4 3-4 3" stroke-linecap="round" stroke-linejoin="round"/><rect x="9" y="4" width="6" height="8" rx="1.5"/><path d="M11 7h2M11 9h2" stroke-linecap="round"/>"#;
const P60: &str = r#"<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6h6M5 8h4M5 10h5" stroke-linecap="round"/>"#;
const P61: &str = r#"<rect x="3" y="7.5" width="10" height="6.5" rx="1.5"/><path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2"/><circle cx="8" cy="10.5" r="1"/><path d="M8 11.5v1" stroke-linecap="round"/>"#;
const P62: &str = r#"<rect x="2" y="4" width="12" height="8" rx="2"/><circle cx="8" cy="8" r="2.5"/><path d="M5 4V2.5M11 4V2.5M5 12v1.5M11 12v1.5" stroke-linecap="round"/>"#;
const P63: &str = r#"<rect x="2" y="4" width="12" height="8" rx="2"/><path d="M6 8h4M8 6v4" stroke-linecap="round"/>"#;
const P64: &str = r#"<rect x="1.5" y="1.5" width="13" height="13" rx="2.5"/>"#;
const P65: &str = r#"<rect x="2" y="6" width="3" height="4" rx="0.8"/><rect x="6.5" y="4" width="3" height="8" rx="0.8"/><rect x="11" y="2" width="3" height="12" rx="0.8"/><path d="M1 13.5h14" stroke-linecap="round"/>"#;
const P66: &str = r#"<rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 7h2M9 7h2M5 9.5h6" stroke-linecap="round"/>"#;
const P67: &str = r#"<circle cx="8" cy="6" r="3"/><path d="M3 14c0-2.8 2.2-5 5-5s5 2.2 5 5" stroke-linecap="round"/><path d="M8 9v2" stroke-linecap="round"/><path d="M6 12h4" stroke-linecap="round"/>"#;
const P68: &str = r#"<circle cx="8" cy="8" r="2.5"/><path d="M8 2v3.5M8 10.5V14M2 8h3.5M10.5 8H14" stroke-linecap="round"/><circle cx="8" cy="2" r="1.2"/><circle cx="8" cy="14" r="1.2"/><circle cx="2" cy="8" r="1.2"/><circle cx="14" cy="8" r="1.2"/>"#;
const P69: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M5 8l1 1 2-3" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P70: &str = r#"<path d="M9.5 2C8 2 6.5 3 6.5 4.5c0 .5.2 1 .5 1.4L3 10l1 3 3-1 4-4c.4.3.9.5 1.4.5 1.5 0 2.5-1.5 2.5-3 0-.5-.1-1-.3-1.3L13 5.5l-1.5 1.5L10 5.5 11.5 4l-1.3-1.7C10 2.1 9.7 2 9.5 2Z" stroke-linejoin="round"/>"#;
const P71: &str = r#"<rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 4V2.5M8 4V2.5M11 4V2.5M5 12v1.5M8 12v1.5M11 12v1.5" stroke-linecap="round"/><path d="M2 7h12M2 9h12" stroke-linecap="round"/>"#;
const P72: &str = r#"<rect x="2" y="5" width="12" height="6" rx="1.5"/><path d="M5 8h2M9 8h2" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/>"#;
const P73: &str = r#"<rect x="1" y="6" width="4" height="4" rx="1"/><rect x="6" y="6" width="4" height="4" rx="1"/><rect x="11" y="6" width="4" height="4" rx="1"/><path d="M5 8h1M10 8h1" stroke-linecap="round"/>"#;
const P74: &str = r#"<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6h6M5 8h4M5 10h5" stroke-linecap="round"/><path d="M10 3V1.5M10 13v1.5" stroke-linecap="round"/>"#;
const P75: &str = r#"<circle cx="8" cy="5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><path d="M1 8h3M12 8h3" stroke-linecap="round"/><path d="M2 10l2-2-2-2M14 10l-2-2 2-2" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P76: &str =
    r#"<path d="M3 3h10v10H3Z" rx="1"/><path d="M6 3v10M3 6h10M3 9h10" stroke-linecap="round"/>"#;
const P77: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M5 8l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 2.5v1M8 12.5v1M2.5 8h1M12.5 8h1" stroke-linecap="round"/>"#;
const P78: &str = r#"<rect x="2" y="3" width="9" height="4" rx="1"/><rect x="2" y="9" width="9" height="4" rx="1"/><circle cx="4" cy="5" r="0.6" fill="currentColor" stroke="none"/><circle cx="4" cy="11" r="0.6" fill="currentColor" stroke="none"/><path d="M11 5h2.5M11 11h2.5M13.5 5v6" stroke-linecap="round"/>"#;
const P79: &str = r#"<path d="M2 11l3-4 3 2 3-5 3 4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="5" cy="7" r="0.8" fill="currentColor" stroke="none"/><circle cx="8" cy="9" r="0.8" fill="currentColor" stroke="none"/><circle cx="11" cy="4" r="0.8" fill="currentColor" stroke="none"/><path d="M2 13.5h12" stroke-linecap="round"/>"#;
const P80: &str = r#"<circle cx="8" cy="8" r="2.5"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.5 3.5l1.5 1.5M11 11l1.5 1.5M3.5 12.5l1.5-1.5M11 5l1.5-1.5" stroke-linecap="round"/><path d="M8 5.5A2.5 2.5 0 0 1 10.5 8" stroke-linecap="round"/>"#;
const P81: &str = r#"<rect x="2" y="5" width="12" height="6" rx="1.5"/><path d="M5 8h2M9 8h2" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/><path d="M5 6.5v3M11 6.5v3" stroke-linecap="round"/>"#;
const P82: &str = r#"<circle cx="8" cy="9" r="5.5"/><path d="M8 9L5.5 6.5" stroke-linecap="round"/><circle cx="8" cy="9" r="1"/><path d="M4 9h1M11 9h1M8 4v1" stroke-linecap="round"/><path d="M5.2 6.2l.7.7M10.8 6.2l-.7.7" stroke-linecap="round"/>"#;
const P83: &str = r#"<circle cx="7" cy="5" r="2.5"/><path d="M3 13c0-2 1.8-3.5 4-3.5" stroke-linecap="round"/><path d="M11 8.5L12.5 10 15 7.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="11.5" cy="11.5" r="2.5"/>"#;
const P84: &str = r#"<rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M6 6l1.5 1.5L10 5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 9.5h4M6 11.5h3" stroke-linecap="round"/>"#;
const P85: &str = r#"<rect x="2" y="2" width="5" height="4" rx="1"/><rect x="9" y="2" width="5" height="4" rx="1"/><rect x="5" y="10" width="6" height="4" rx="1"/><path d="M4.5 6v2h7V6" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 8v2" stroke-linecap="round"/>"#;
const P86: &str = r#"<rect x="2" y="3" width="8" height="10" rx="1.5"/><path d="M5 6h2M5 8.5h2" stroke-linecap="round"/><circle cx="6" cy="11" r="0.5" fill="currentColor"/><path d="M12 6l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M14 8h-4" stroke-linecap="round"/>"#;
const P87: &str = r#"<path d="M8 2l5 4v4l-5 4L3 10V6L8 2Z" stroke-linejoin="round"/><path d="M5.5 8l2 2 3-3" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P88: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" stroke-linecap="round"/><path d="M6 9.5l1 1 2-2.5" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P89: &str = r#"<rect x="1" y="3" width="14" height="10" rx="1.5"/><path d="M1 6h14" stroke-linecap="round"/><rect x="3" y="8.5" width="4" height="2.5" rx="0.8"/><rect x="9" y="8.5" width="4" height="2.5" rx="0.8"/><path d="M5 6V4.5M11 6V4.5" stroke-linecap="round"/>"#;
const P90: &str = r#"<rect x="5" y="4" width="6" height="8" rx="1.5"/><path d="M2 7h3M11 7h3M2 10h3M11 10h3" stroke-linecap="round"/><path d="M7 7h2M7 9h2" stroke-linecap="round"/>"#;
const P91: &str = r#"<path d="M2 4h12M2 8h12M2 12h12" stroke-linecap="round"/><path d="M10 2l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 6l-2 2 2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 10l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P92: &str = r#"<rect x="2" y="3" width="12" height="4" rx="1"/><rect x="2" y="9" width="12" height="4" rx="1"/><path d="M5 5h3M5 11h3" stroke-linecap="round"/><path d="M11 5l1-1M11 11l1-1" stroke-linecap="round"/>"#;
const P93: &str = r#"<circle cx="8" cy="8" r="2"/><path d="M8 6V2M8 14v-4M6 8H2M14 8h-4" stroke-linecap="round"/><circle cx="8" cy="2" r="1"/><circle cx="8" cy="14" r="1"/><circle cx="2" cy="8" r="1"/><circle cx="14" cy="8" r="1"/>"#;
const P94: &str = r#"<path d="M3 8h10" stroke-linecap="round" stroke-width="2"/><path d="M5 4v4M8 4v4M11 4v4M5 8v4M8 8v4M11 8v4" stroke-linecap="round"/>"#;
const P95: &str = r#"<path d="M2 5h4l2 3-2 3H2" stroke-linejoin="round"/><path d="M8 5h4l2 3-2 3H8" stroke-linejoin="round"/><circle cx="5" cy="8" r="1" fill="currentColor" stroke="none"/>"#;
const P96: &str = r#"<rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M6 5h4M6 7.5h4M6 10h2" stroke-linecap="round"/><path d="M10 9.5l1.5 1.5L10 12.5" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P97: &str = r#"<path d="M5 6c0-1.7 1.3-3 3-3s3 1.3 3 3v3l1.5 1.5H3.5L5 9V6Z" stroke-linejoin="round"/><path d="M6.5 12.5c0 .8.7 1.5 1.5 1.5s1.5-.7 1.5-1.5" stroke-linecap="round"/>"#;
const P98: &str = r#"<circle cx="8" cy="5" r="2.5"/><path d="M4 13c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><path d="M12 3l1 1-1 1M14 4h-3" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P99: &str = r#"<rect x="3" y="5" width="10" height="7" rx="1.5"/><path d="M8 2v3" stroke-linecap="round"/><circle cx="8" cy="9" r="1.5"/><path d="M8 10.5V11" stroke-linecap="round"/><circle cx="5" cy="2" r="1"/><circle cx="11" cy="2" r="1"/><path d="M6 2h4" stroke-linecap="round"/>"#;
const P100: &str = r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l2.5 2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/>"#;
const P101: &str = r#"<rect x="2" y="3" width="5" height="4" rx="1"/><rect x="9" y="9" width="5" height="4" rx="1"/><path d="M7 5h2l3 4h-2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 7v2l3 4" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P102: &str = r#"<rect x="3" y="2" width="10" height="8" rx="1.5"/><path d="M6.5 6l1 1 2-2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 10v4l2-1 2 1v-4" stroke-linejoin="round"/>"#;
const P103: &str = r#"<circle cx="8" cy="8" r="4.5"/><path d="M8 5.5v5M6 8h4" stroke-linecap="round"/><path d="M13 3l1 1M13 13l1-1M2 3l1 1M2 13l1-1" stroke-linecap="round"/>"#;
const P104: &str = r#"<rect x="2" y="6" width="5" height="7" rx="1"/><path d="M3.5 9h2M3.5 11h2" stroke-linecap="round"/><rect x="9" y="3" width="5" height="5" rx="1"/><path d="M10.5 5.5h2" stroke-linecap="round"/><path d="M11.5 4v3" stroke-linecap="round"/><path d="M9 10h5v3H9z" rx="1"/><circle cx="11.5" cy="11.5" r="0.5" fill="currentColor" stroke="none"/>"#;
const P105: &str = r#"<path d="M8 2L3 4.5v4c0 3 2.2 5 5 6.5 2.8-1.5 5-3.5 5-6.5v-4L8 2Z" stroke-linejoin="round"/><path d="M6 8l1.5 1.5L10 7" stroke-linecap="round" stroke-linejoin="round"/>"#;
const P106: &str = r#"<circle cx="8" cy="8" r="2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.5 3.5l1.5 1.5M11 11l1.5 1.5M3.5 12.5l1.5-1.5M11 5l1.5-1.5" stroke-linecap="round"/>"#;
const P107: &str = r#"<rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M8 6v4M6 8h4" stroke-linecap="round"/>"#;
const P108: &str = r#"<rect x="1" y="3" width="14" height="10" rx="1.5" stroke-dasharray="3 1.5"/><rect x="3" y="6" width="4" height="4" rx="1"/><rect x="9" y="6" width="4" height="4" rx="1"/>"#;
const P109: &str = r#"<rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5 14h6M8 11v3" stroke-linecap="round"/>"#;
const P110: &str = r#"<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" stroke-linecap="round"/>"#;
const P111: &str = r#"<rect x="1" y="2" width="14" height="12" rx="2"/><rect x="3" y="5" width="3" height="3" rx="0.7"/><rect x="7" y="5" width="3" height="3" rx="0.7"/><rect x="5" y="9" width="3" height="3" rx="0.7"/>"#;
const P112: &str = r#"<circle cx="3" cy="8" r="2"/><circle cx="13" cy="4" r="2"/><circle cx="13" cy="12" r="2"/><path d="M5 8l6-3M5 8l6 3" stroke-linecap="round"/>"#;
const P113: &str = r#"<path d="M4 3v10M7 3v10M10 3v10" stroke-linecap="round"/><path d="M12 8l2 0M14 8l-2-2M14 8l-2 2" stroke-linecap="round" stroke-linejoin="round"/>"#;

/// The icon packs', by node type.
pub fn pack(node_type: &str) -> Option<&'static str> {
    Some(match node_type {
        "aws:lambda" => P0,
        "aws:ec2" => P1,
        "aws:ecs" => P2,
        "aws:eks" => P3,
        "aws:fargate" => P4,
        "aws:s3" => P5,
        "aws:efs" => P6,
        "aws:dynamodb" => P7,
        "aws:rds" => P8,
        "aws:aurora" => P9,
        "aws:elasticache" => P10,
        "aws:redshift" => P11,
        "aws:vpc" => P12,
        "aws:subnet" => P13,
        "aws:internet-gateway" => P14,
        "aws:nat-gateway" => P15,
        "aws:route-table" => P16,
        "aws:cloudfront" => P17,
        "aws:route53" => P18,
        "aws:elb" => P19,
        "aws:api-gateway" => P20,
        "aws:iam" => P21,
        "aws:cognito" => P22,
        "aws:waf" => P23,
        "aws:kms" => P24,
        "aws:secrets-manager" => P25,
        "aws:sqs" => P26,
        "aws:sns" => P27,
        "aws:eventbridge" => P28,
        "aws:step-functions" => P29,
        "aws:kinesis" => P30,
        "aws:glue" => P31,
        "aws:sagemaker" => P32,
        "aws:cloudwatch" => P33,
        "gcp:cloud-run" => P34,
        "gcp:cloud-functions" => P35,
        "gcp:gke" => P3,
        "gcp:cloud-sql" => P8,
        "gcp:bigquery" => P36,
        "gcp:pub-sub" => P27,
        "gcp:cloud-storage" => P5,
        "gcp:firestore" => P37,
        "gcp:spanner" => P38,
        "gcp:cloud-cdn" => P17,
        "gcp:cloud-dns" => P18,
        "gcp:cloud-armor" => P39,
        "gcp:vertex-ai" => P40,
        "gcp:cloud-endpoints" => P20,
        "gcp:memorystore" => P10,
        "azure:functions" => P41,
        "azure:app-service" => P42,
        "azure:aks" => P43,
        "azure:sql-database" => P8,
        "azure:cosmos-db" => P44,
        "azure:service-bus" => P26,
        "azure:blob-storage" => P45,
        "azure:front-door" => P46,
        "azure:api-management" => P47,
        "azure:key-vault" => P48,
        "azure:active-directory" => P49,
        "azure:cognitive-services" => P50,
        "azure:event-hub" => P30,
        "azure:redis-cache" => P51,
        "azure:container-instances" => P2,
        "k8s:pod" => P52,
        "k8s:deployment" => P53,
        "k8s:statefulset" => P54,
        "k8s:daemonset" => P55,
        "k8s:job" => P56,
        "k8s:cronjob" => P57,
        "k8s:service" => P58,
        "k8s:ingress" => P59,
        "k8s:configmap" => P60,
        "k8s:secret" => P61,
        "k8s:persistent-volume" => P62,
        "k8s:pvc" => P63,
        "k8s:namespace" => P64,
        "k8s:hpa" => P65,
        "ai:llm" => P66,
        "ai:agent" => P67,
        "ai:orchestrator" => P68,
        "ai:vector-store" => P69,
        "ai:tool" => P70,
        "ai:memory" => P71,
        "ai:guardrail" => P39,
        "ai:embedding-model" => P72,
        "ai:rag-pipeline" => P73,
        "ai:prompt-template" => P74,
        "ai:api-gateway" => P20,
        "ai:human-in-the-loop" => P75,
        "ai:knowledge-base" => P76,
        "ai:eval-monitor" => P77,
        "ai:mcp-server" => P78,
        "ai:observability" => P79,
        "fluxnova:engine" => P80,
        "fluxnova:rest-api" => P81,
        "fluxnova:cockpit" => P82,
        "fluxnova:admin" => P83,
        "fluxnova:tasklist" => P84,
        "fluxnova:modeler" => P85,
        "fluxnova:external-task-worker" => P86,
        "fluxnova:dmn-engine" => P87,
        "fluxnova:process-db" => P88,
        "fluxnova:platform" => P89,
        "messaging:message-broker" => P90,
        "messaging:event-stream" => P91,
        "messaging:message-queue" => P92,
        "messaging:pub-sub" => P93,
        "messaging:event-bus" => P94,
        "messaging:stream-processor" => P95,
        "messaging:schema-registry" => P96,
        "messaging:notification-service" => P97,
        "identity:identity-provider" => P98,
        "identity:oauth-server" => P99,
        "identity:oidc-provider" => P100,
        "identity:saml-provider" => P101,
        "identity:certificate-authority" => P102,
        "identity:token-service" => P103,
        "identity:mfa-service" => P104,
        "identity:policy-engine" => P105,
        "opengris:scheduler" => P106,
        "opengris:worker" => P107,
        "opengris:worker-manager" => P108,
        "opengris:client" => P109,
        "opengris:object-storage" => P110,
        "opengris:cluster" => P111,
        "opengris:task-graph" => P112,
        "opengris:parallel-function" => P113,
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy)]
pub struct CardColorSet {
    pub bg: [u8; 4],
    pub border: [u8; 4],
    pub subj_text: [u8; 4],
    pub accent: [u8; 4],
    pub tag_bg: [u8; 4],
    pub tag_text: [u8; 4],
    pub room_bg: [u8; 4],
    pub room_text: [u8; 4],
}

#[derive(Debug, Clone, Copy)]
pub struct SubjectPalette {
    pub lecture: CardColorSet,
    pub seminar: CardColorSet,
    pub lab: CardColorSet,
    pub practice: CardColorSet,
}

#[derive(Debug, Clone, Copy)]
pub struct ThemeConfig {
    pub is_light: bool,
    pub canvas_bg: [u8; 4],
    pub title_bar_bg: [u8; 4],
    pub title_text_color: [u8; 4],
    pub title_accent_bar: [u8; 4],
    pub badge_bg: [u8; 4],
    pub badge_text: [u8; 4],
    pub time_color: [u8; 4],
    pub day_text_color: [u8; 4],
    pub col_bg1: [u8; 4],
    pub col_bg2: [u8; 4],
    pub border_divider: [u8; 4],
    pub palettes: &'static [SubjectPalette; 10],
}

const fn hex(s: &str) -> [u8; 4] {
    let b = s.as_bytes();
    let r = hex_byte(b[1], b[2]);
    let g = hex_byte(b[3], b[4]);
    let bl = hex_byte(b[5], b[6]);
    [r, g, bl, 255]
}

const fn hex_nibble(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        b'a'..=b'f' => c - b'a' + 10,
        b'A'..=b'F' => c - b'A' + 10,
        _ => 0,
    }
}

const fn hex_byte(hi: u8, lo: u8) -> u8 {
    (hex_nibble(hi) << 4) | hex_nibble(lo)
}

pub const DAY_DOT_COLORS: [[u8; 4]; 6] = [
    hex("#3B82F6"),
    hex("#10B981"),
    hex("#F59E0B"),
    hex("#EF4444"),
    hex("#8B5CF6"),
    hex("#06B6D4"),
];

pub static FRESH_SLATE_PALETTES: [SubjectPalette; 10] = [
    // 1. Sky Azure
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#081730"), border: hex("#2563EB"), subj_text: hex("#FFFFFF"),
            accent: hex("#93C5FD"), tag_bg: hex("#1D4ED8"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#1D4ED8"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#122B54"), border: hex("#38BDF8"), subj_text: hex("#F8FAFC"),
            accent: hex("#BAE6FD"), tag_bg: hex("#38BDF8"), tag_text: hex("#082F49"),
            room_bg: hex("#38BDF8"), room_text: hex("#082F49"),
        },
        lab: CardColorSet {
            bg: hex("#0A2540"), border: hex("#00F2FE"), subj_text: hex("#F0F9FF"),
            accent: hex("#67E8F9"), tag_bg: hex("#00F2FE"), tag_text: hex("#082F49"),
            room_bg: hex("#0284C7"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#181A3D"), border: hex("#818CF8"), subj_text: hex("#EEF2FF"),
            accent: hex("#C7D2FE"), tag_bg: hex("#818CF8"), tag_text: hex("#0F172A"),
            room_bg: hex("#4F46E5"), room_text: hex("#FFFFFF"),
        },
    },
    // 2. Emerald Mint
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#042217"), border: hex("#059669"), subj_text: hex("#FFFFFF"),
            accent: hex("#6EE7B7"), tag_bg: hex("#047857"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#047857"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#0D4230"), border: hex("#34D399"), subj_text: hex("#F0FDF4"),
            accent: hex("#A7F3D0"), tag_bg: hex("#34D399"), tag_text: hex("#022C22"),
            room_bg: hex("#34D399"), room_text: hex("#022C22"),
        },
        lab: CardColorSet {
            bg: hex("#042D2B"), border: hex("#14B8A6"), subj_text: hex("#F0FDFA"),
            accent: hex("#5EEAD4"), tag_bg: hex("#14B8A6"), tag_text: hex("#042F2E"),
            room_bg: hex("#0D9488"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#153610"), border: hex("#84CC16"), subj_text: hex("#F7FEE7"),
            accent: hex("#BEF264"), tag_bg: hex("#84CC16"), tag_text: hex("#14532D"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
    },
    // 3. Warm Amber
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#2B1705"), border: hex("#D97706"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDE68A"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B45309"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#452608"), border: hex("#FBBF24"), subj_text: hex("#FFFBEB"),
            accent: hex("#FED7AA"), tag_bg: hex("#FBBF24"), tag_text: hex("#451A03"),
            room_bg: hex("#FBBF24"), room_text: hex("#451A03"),
        },
        lab: CardColorSet {
            bg: hex("#3A1F06"), border: hex("#F59E0B"), subj_text: hex("#FFFBEB"),
            accent: hex("#FCD34D"), tag_bg: hex("#FCD34D"), tag_text: hex("#451A03"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#331B05"), border: hex("#EAB308"), subj_text: hex("#FEFCE8"),
            accent: hex("#FDE047"), tag_bg: hex("#EAB308"), tag_text: hex("#451A03"),
            room_bg: hex("#CA8A04"), room_text: hex("#FFFFFF"),
        },
    },
    // 4. Ruby Crimson
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#2B0A0E"), border: hex("#DC2626"), subj_text: hex("#FFFFFF"),
            accent: hex("#FECACA"), tag_bg: hex("#B91C1C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B91C1C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#4A1118"), border: hex("#F87171"), subj_text: hex("#FEF2F2"),
            accent: hex("#FEE2E2"), tag_bg: hex("#F87171"), tag_text: hex("#450A0A"),
            room_bg: hex("#F87171"), room_text: hex("#450A0A"),
        },
        lab: CardColorSet {
            bg: hex("#3B0D14"), border: hex("#EF4444"), subj_text: hex("#FEF2F2"),
            accent: hex("#FCA5A5"), tag_bg: hex("#EF4444"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#DC2626"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#360910"), border: hex("#E11D48"), subj_text: hex("#FFF1F2"),
            accent: hex("#FDA4AF"), tag_bg: hex("#E11D48"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#BE123C"), room_text: hex("#FFFFFF"),
        },
    },
    // 5. Roasted Bronze
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#211209"), border: hex("#92400E"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDE68A"), tag_bg: hex("#78350F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#78350F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#3D2010"), border: hex("#D97706"), subj_text: hex("#FFFBEB"),
            accent: hex("#FED7AA"), tag_bg: hex("#D97706"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#2F190D"), border: hex("#B45309"), subj_text: hex("#FFFBEB"),
            accent: hex("#FCD34D"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#92400E"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#29150B"), border: hex("#CA8A04"), subj_text: hex("#FEFCE8"),
            accent: hex("#FEF08A"), tag_bg: hex("#CA8A04"), tag_text: hex("#422006"),
            room_bg: hex("#A16207"), room_text: hex("#FFFFFF"),
        },
    },
    // 6. Electric Violet
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#1A0E30"), border: hex("#7C3AED"), subj_text: hex("#FFFFFF"),
            accent: hex("#D8B4FE"), tag_bg: hex("#6D28D9"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#6D28D9"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#35185C"), border: hex("#C084FC"), subj_text: hex("#FAF5FF"),
            accent: hex("#E9D5FF"), tag_bg: hex("#C084FC"), tag_text: hex("#2E1065"),
            room_bg: hex("#C084FC"), room_text: hex("#2E1065"),
        },
        lab: CardColorSet {
            bg: hex("#26063F"), border: hex("#E879F9"), subj_text: hex("#FDF4FF"),
            accent: hex("#F0ABFC"), tag_bg: hex("#E879F9"), tag_text: hex("#3B0764"),
            room_bg: hex("#C026D3"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#191642"), border: hex("#6366F1"), subj_text: hex("#EEF2FF"),
            accent: hex("#A5B4FC"), tag_bg: hex("#6366F1"), tag_text: hex("#1E1B4B"),
            room_bg: hex("#4F46E5"), room_text: hex("#FFFFFF"),
        },
    },
    // 7. Vibrant Teal
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#042224"), border: hex("#0D9488"), subj_text: hex("#FFFFFF"),
            accent: hex("#5EEAD4"), tag_bg: hex("#0F766E"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0F766E"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#0E3E42"), border: hex("#2DD4BF"), subj_text: hex("#F0FDFA"),
            accent: hex("#CCFBF1"), tag_bg: hex("#2DD4BF"), tag_text: hex("#042F2E"),
            room_bg: hex("#2DD4BF"), room_text: hex("#042F2E"),
        },
        lab: CardColorSet {
            bg: hex("#04282D"), border: hex("#06B6D4"), subj_text: hex("#ECFDF5"),
            accent: hex("#67E8F9"), tag_bg: hex("#06B6D4"), tag_text: hex("#042F2E"),
            room_bg: hex("#0891B2"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#072435"), border: hex("#38BDF8"), subj_text: hex("#F0F9FF"),
            accent: hex("#7DD3FC"), tag_bg: hex("#38BDF8"), tag_text: hex("#082F49"),
            room_bg: hex("#0284C7"), room_text: hex("#FFFFFF"),
        },
    },
    // 8. Sunset Orange
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#2C1204"), border: hex("#EA580C"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDBA74"), tag_bg: hex("#C2410C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#C2410C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#471C07"), border: hex("#FB923C"), subj_text: hex("#FFF7ED"),
            accent: hex("#FFEDD5"), tag_bg: hex("#FB923C"), tag_text: hex("#431407"),
            room_bg: hex("#FB923C"), room_text: hex("#431407"),
        },
        lab: CardColorSet {
            bg: hex("#381505"), border: hex("#F97316"), subj_text: hex("#FFF7ED"),
            accent: hex("#FED7AA"), tag_bg: hex("#F97316"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#EA580C"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#341705"), border: hex("#F59E0B"), subj_text: hex("#FFFBEB"),
            accent: hex("#FDE68A"), tag_bg: hex("#F59E0B"), tag_text: hex("#451A03"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
    },
    // 9. Rose Magenta
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#2C0815"), border: hex("#E11D48"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDA4AF"), tag_bg: hex("#BE123C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#BE123C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#54132C"), border: hex("#FB7185"), subj_text: hex("#FDF2F8"),
            accent: hex("#FCE7F3"), tag_bg: hex("#FB7185"), tag_text: hex("#4C0519"),
            room_bg: hex("#FB7185"), room_text: hex("#4C0519"),
        },
        lab: CardColorSet {
            bg: hex("#380617"), border: hex("#F43F5E"), subj_text: hex("#FFF1F2"),
            accent: hex("#FDA4AF"), tag_bg: hex("#F43F5E"), tag_text: hex("#4C0519"),
            room_bg: hex("#E11D48"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#2C0A33"), border: hex("#C084FC"), subj_text: hex("#FAF5FF"),
            accent: hex("#E9D5FF"), tag_bg: hex("#C084FC"), tag_text: hex("#2E1065"),
            room_bg: hex("#9333EA"), room_text: hex("#FFFFFF"),
        },
    },
    // 10. Lime Chartreuse
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#142207"), border: hex("#65A30D"), subj_text: hex("#FFFFFF"),
            accent: hex("#BEF264"), tag_bg: hex("#4D7C0F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#4D7C0F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#233B0B"), border: hex("#A3E635"), subj_text: hex("#F7FEE7"),
            accent: hex("#ECFCCB"), tag_bg: hex("#A3E635"), tag_text: hex("#14532D"),
            room_bg: hex("#A3E635"), room_text: hex("#14532D"),
        },
        lab: CardColorSet {
            bg: hex("#1B2E09"), border: hex("#84CC16"), subj_text: hex("#F7FEE7"),
            accent: hex("#D9F99D"), tag_bg: hex("#84CC16"), tag_text: hex("#14532D"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#1E320A"), border: hex("#4ADE80"), subj_text: hex("#F0FDF4"),
            accent: hex("#BBF7D0"), tag_bg: hex("#4ADE80"), tag_text: hex("#052E16"),
            room_bg: hex("#16A34A"), room_text: hex("#FFFFFF"),
        },
    },
];

pub static CLEAN_AIR_LIGHT_PALETTES: [SubjectPalette; 10] = [
    // 1. Sky Blue
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#BFDBFE"), border: hex("#1D4ED8"), subj_text: hex("#0F172A"),
            accent: hex("#1E40AF"), tag_bg: hex("#1D4ED8"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#1E40AF"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#F0F9FF"), border: hex("#0284C7"), subj_text: hex("#1E293B"),
            accent: hex("#0369A1"), tag_bg: hex("#0284C7"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0284C7"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#E0F2FE"), border: hex("#0891B2"), subj_text: hex("#0F172A"),
            accent: hex("#0E7490"), tag_bg: hex("#0891B2"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0891B2"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#EEF2FF"), border: hex("#4F46E5"), subj_text: hex("#0F172A"),
            accent: hex("#4338CA"), tag_bg: hex("#4F46E5"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#4F46E5"), room_text: hex("#FFFFFF"),
        },
    },
    // 2. Fresh Emerald
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#A7F3D0"), border: hex("#047857"), subj_text: hex("#0F172A"),
            accent: hex("#064E3B"), tag_bg: hex("#047857"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#047857"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#ECFDF5"), border: hex("#059669"), subj_text: hex("#1E293B"),
            accent: hex("#047857"), tag_bg: hex("#059669"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#059669"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#CCFBF1"), border: hex("#0D9488"), subj_text: hex("#0F172A"),
            accent: hex("#115E59"), tag_bg: hex("#0D9488"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0D9488"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#F7FEE7"), border: hex("#65A30D"), subj_text: hex("#0F172A"),
            accent: hex("#4D7C0F"), tag_bg: hex("#65A30D"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
    },
    // 3. Warm Amber
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#FDE68A"), border: hex("#B45309"), subj_text: hex("#0F172A"),
            accent: hex("#78350F"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B45309"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FFFBEB"), border: hex("#D97706"), subj_text: hex("#1E293B"),
            accent: hex("#B45309"), tag_bg: hex("#D97706"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#FEF08A"), border: hex("#EA580C"), subj_text: hex("#0F172A"),
            accent: hex("#9A3412"), tag_bg: hex("#EA580C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#EA580C"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#FEF9C3"), border: hex("#CA8A04"), subj_text: hex("#0F172A"),
            accent: hex("#854D0E"), tag_bg: hex("#CA8A04"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#CA8A04"), room_text: hex("#FFFFFF"),
        },
    },
    // 4. Ruby Crimson
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#FECDD3"), border: hex("#B91C1C"), subj_text: hex("#0F172A"),
            accent: hex("#7F1D1D"), tag_bg: hex("#B91C1C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B91C1C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FFF1F2"), border: hex("#DC2626"), subj_text: hex("#1E293B"),
            accent: hex("#991B1B"), tag_bg: hex("#DC2626"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#DC2626"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#FFE4E6"), border: hex("#EF4444"), subj_text: hex("#0F172A"),
            accent: hex("#B91C1C"), tag_bg: hex("#EF4444"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#EF4444"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#FEE2E2"), border: hex("#E11D48"), subj_text: hex("#0F172A"),
            accent: hex("#9F1239"), tag_bg: hex("#E11D48"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#E11D48"), room_text: hex("#FFFFFF"),
        },
    },
    // 5. Roasted Bronze
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#E7D7CB"), border: hex("#78350F"), subj_text: hex("#0F172A"),
            accent: hex("#451A03"), tag_bg: hex("#78350F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#78350F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FBF8F5"), border: hex("#92400E"), subj_text: hex("#1E293B"),
            accent: hex("#78350F"), tag_bg: hex("#92400E"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#92400E"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#EFE5DC"), border: hex("#B45309"), subj_text: hex("#0F172A"),
            accent: hex("#78350F"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B45309"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#F5EBE1"), border: hex("#A16207"), subj_text: hex("#0F172A"),
            accent: hex("#713F12"), tag_bg: hex("#A16207"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#A16207"), room_text: hex("#FFFFFF"),
        },
    },
    // 6. Purple
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#DDD6FE"), border: hex("#6D28D9"), subj_text: hex("#0F172A"),
            accent: hex("#4C1D95"), tag_bg: hex("#6D28D9"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#6D28D9"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FAF5FF"), border: hex("#7C3AED"), subj_text: hex("#1E293B"),
            accent: hex("#6D28D9"), tag_bg: hex("#7C3AED"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#7C3AED"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#F5D0FE"), border: hex("#C026D3"), subj_text: hex("#0F172A"),
            accent: hex("#86198F"), tag_bg: hex("#C026D3"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#C026D3"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#E0E7FF"), border: hex("#4338CA"), subj_text: hex("#0F172A"),
            accent: hex("#3730A3"), tag_bg: hex("#4338CA"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#4338CA"), room_text: hex("#FFFFFF"),
        },
    },
    // 7. Teal
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#99F6E4"), border: hex("#0F766E"), subj_text: hex("#0F172A"),
            accent: hex("#115E59"), tag_bg: hex("#0F766E"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0F766E"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#F0FDFA"), border: hex("#0D9488"), subj_text: hex("#1E293B"),
            accent: hex("#0F766E"), tag_bg: hex("#0D9488"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0D9488"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#CFFAFE"), border: hex("#0284C7"), subj_text: hex("#0F172A"),
            accent: hex("#0369A1"), tag_bg: hex("#0284C7"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0284C7"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#D1FAE5"), border: hex("#059669"), subj_text: hex("#0F172A"),
            accent: hex("#047857"), tag_bg: hex("#059669"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#059669"), room_text: hex("#FFFFFF"),
        },
    },
    // 8. Sunset Orange
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#FED7AA"), border: hex("#C2410C"), subj_text: hex("#0F172A"),
            accent: hex("#7C2D12"), tag_bg: hex("#C2410C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#C2410C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FFF7ED"), border: hex("#EA580C"), subj_text: hex("#1E293B"),
            accent: hex("#9A3412"), tag_bg: hex("#EA580C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#EA580C"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#FFEDD5"), border: hex("#F97316"), subj_text: hex("#0F172A"),
            accent: hex("#9A3412"), tag_bg: hex("#F97316"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#F97316"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#FEF3C7"), border: hex("#D97706"), subj_text: hex("#0F172A"),
            accent: hex("#92400E"), tag_bg: hex("#D97706"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
    },
    // 9. Rose
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#FBCFE8"), border: hex("#BE123C"), subj_text: hex("#0F172A"),
            accent: hex("#881337"), tag_bg: hex("#BE123C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#BE123C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#FDF2F8"), border: hex("#E11D48"), subj_text: hex("#1E293B"),
            accent: hex("#BE123C"), tag_bg: hex("#E11D48"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#E11D48"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#FFE4E6"), border: hex("#F43F5E"), subj_text: hex("#0F172A"),
            accent: hex("#9F1239"), tag_bg: hex("#F43F5E"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#F43F5E"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#FCE7F3"), border: hex("#DB2777"), subj_text: hex("#0F172A"),
            accent: hex("#9D174D"), tag_bg: hex("#DB2777"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#DB2777"), room_text: hex("#FFFFFF"),
        },
    },
    // 10. Lime Chartreuse
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#D9F99D"), border: hex("#4D7C0F"), subj_text: hex("#0F172A"),
            accent: hex("#365314"), tag_bg: hex("#4D7C0F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#4D7C0F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#F7FEE7"), border: hex("#65A30D"), subj_text: hex("#1E293B"),
            accent: hex("#4D7C0F"), tag_bg: hex("#65A30D"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#ECFCCB"), border: hex("#84CC16"), subj_text: hex("#0F172A"),
            accent: hex("#3F6212"), tag_bg: hex("#84CC16"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#84CC16"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#DCFCE7"), border: hex("#16A34A"), subj_text: hex("#0F172A"),
            accent: hex("#14532D"), tag_bg: hex("#16A34A"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#16A34A"), room_text: hex("#FFFFFF"),
        },
    },
];

pub static VIBRANT_TINT_PALETTES: [SubjectPalette; 10] = [
    // 1. Sky
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#1D4ED8"), subj_text: hex("#FFFFFF"),
            accent: hex("#60A5FA"), tag_bg: hex("#1D4ED8"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#1E40AF"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#38BDF8"), subj_text: hex("#F1F5F9"),
            accent: hex("#BAE6FD"), tag_bg: hex("#38BDF8"), tag_text: hex("#082F49"),
            room_bg: hex("#38BDF8"), room_text: hex("#082F49"),
        },
        lab: CardColorSet {
            bg: hex("#0B132B"), border: hex("#06B6D4"), subj_text: hex("#FFFFFF"),
            accent: hex("#67E8F9"), tag_bg: hex("#06B6D4"), tag_text: hex("#082F49"),
            room_bg: hex("#0891B2"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#131A2E"), border: hex("#818CF8"), subj_text: hex("#FFFFFF"),
            accent: hex("#C7D2FE"), tag_bg: hex("#818CF8"), tag_text: hex("#0F172A"),
            room_bg: hex("#4F46E5"), room_text: hex("#FFFFFF"),
        },
    },
    // 2. Emerald
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#047857"), subj_text: hex("#FFFFFF"),
            accent: hex("#34D399"), tag_bg: hex("#047857"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#047857"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#34D399"), subj_text: hex("#F1F5F9"),
            accent: hex("#A7F3D0"), tag_bg: hex("#34D399"), tag_text: hex("#022C22"),
            room_bg: hex("#34D399"), room_text: hex("#022C22"),
        },
        lab: CardColorSet {
            bg: hex("#0B1A1E"), border: hex("#10B981"), subj_text: hex("#FFFFFF"),
            accent: hex("#6EE7B7"), tag_bg: hex("#10B981"), tag_text: hex("#022C22"),
            room_bg: hex("#059669"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#131D24"), border: hex("#84CC16"), subj_text: hex("#FFFFFF"),
            accent: hex("#BEF264"), tag_bg: hex("#84CC16"), tag_text: hex("#14532D"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
    },
    // 3. Warm Amber
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#B45309"), subj_text: hex("#FFFFFF"),
            accent: hex("#FBBF24"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B45309"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#FBBF24"), subj_text: hex("#F1F5F9"),
            accent: hex("#FED7AA"), tag_bg: hex("#FBBF24"), tag_text: hex("#451A03"),
            room_bg: hex("#FBBF24"), room_text: hex("#451A03"),
        },
        lab: CardColorSet {
            bg: hex("#1A1412"), border: hex("#F59E0B"), subj_text: hex("#FFFFFF"),
            accent: hex("#FCD34D"), tag_bg: hex("#F59E0B"), tag_text: hex("#451A03"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#181512"), border: hex("#EAB308"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDE047"), tag_bg: hex("#EAB308"), tag_text: hex("#451A03"),
            room_bg: hex("#CA8A04"), room_text: hex("#FFFFFF"),
        },
    },
    // 4. Ruby Crimson
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#B91C1C"), subj_text: hex("#FFFFFF"),
            accent: hex("#F87171"), tag_bg: hex("#B91C1C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#B91C1C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#EF4444"), subj_text: hex("#F1F5F9"),
            accent: hex("#FCA5A5"), tag_bg: hex("#EF4444"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#DC2626"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#1A0E10"), border: hex("#F87171"), subj_text: hex("#FFFFFF"),
            accent: hex("#FECACA"), tag_bg: hex("#F87171"), tag_text: hex("#450A0A"),
            room_bg: hex("#B91C1C"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#170D12"), border: hex("#E11D48"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDA4AF"), tag_bg: hex("#E11D48"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#BE123C"), room_text: hex("#FFFFFF"),
        },
    },
    // 5. Roasted Bronze
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#78350F"), subj_text: hex("#FFFFFF"),
            accent: hex("#FCD34D"), tag_bg: hex("#78350F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#78350F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#D97706"), subj_text: hex("#F1F5F9"),
            accent: hex("#FED7AA"), tag_bg: hex("#D97706"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
        lab: CardColorSet {
            bg: hex("#18120F"), border: hex("#B45309"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDE68A"), tag_bg: hex("#B45309"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#92400E"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#16110D"), border: hex("#CA8A04"), subj_text: hex("#FFFFFF"),
            accent: hex("#FEF08A"), tag_bg: hex("#CA8A04"), tag_text: hex("#422006"),
            room_bg: hex("#A16207"), room_text: hex("#FFFFFF"),
        },
    },
    // 6. Purple
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#6D28D9"), subj_text: hex("#FFFFFF"),
            accent: hex("#C084FC"), tag_bg: hex("#6D28D9"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#6D28D9"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#C084FC"), subj_text: hex("#F1F5F9"),
            accent: hex("#E9D5FF"), tag_bg: hex("#C084FC"), tag_text: hex("#2E1065"),
            room_bg: hex("#C084FC"), room_text: hex("#2E1065"),
        },
        lab: CardColorSet {
            bg: hex("#141126"), border: hex("#D946EF"), subj_text: hex("#FFFFFF"),
            accent: hex("#F0ABFC"), tag_bg: hex("#D946EF"), tag_text: hex("#3B0764"),
            room_bg: hex("#C026D3"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#15132B"), border: hex("#6366F1"), subj_text: hex("#FFFFFF"),
            accent: hex("#A5B4FC"), tag_bg: hex("#6366F1"), tag_text: hex("#1E1B4B"),
            room_bg: hex("#4F46E5"), room_text: hex("#FFFFFF"),
        },
    },
    // 7. Teal
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#0F766E"), subj_text: hex("#FFFFFF"),
            accent: hex("#2DD4BF"), tag_bg: hex("#0F766E"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#0F766E"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#2DD4BF"), subj_text: hex("#F1F5F9"),
            accent: hex("#CCFBF1"), tag_bg: hex("#2DD4BF"), tag_text: hex("#042F2E"),
            room_bg: hex("#2DD4BF"), room_text: hex("#042F2E"),
        },
        lab: CardColorSet {
            bg: hex("#0A1820"), border: hex("#10B981"), subj_text: hex("#FFFFFF"),
            accent: hex("#6EE7B7"), tag_bg: hex("#10B981"), tag_text: hex("#022C22"),
            room_bg: hex("#059669"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#0B1626"), border: hex("#38BDF8"), subj_text: hex("#F0F9FF"),
            accent: hex("#7DD3FC"), tag_bg: hex("#38BDF8"), tag_text: hex("#082F49"),
            room_bg: hex("#0284C7"), room_text: hex("#FFFFFF"),
        },
    },
    // 8. Sunset Orange
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#EA580C"), subj_text: hex("#FFFFFF"),
            accent: hex("#FB923C"), tag_bg: hex("#C2410C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#C2410C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#FB923C"), subj_text: hex("#F1F5F9"),
            accent: hex("#FED7AA"), tag_bg: hex("#FB923C"), tag_text: hex("#431407"),
            room_bg: hex("#FB923C"), room_text: hex("#431407"),
        },
        lab: CardColorSet {
            bg: hex("#1A130E"), border: hex("#F97316"), subj_text: hex("#FFFFFF"),
            accent: hex("#FED7AA"), tag_bg: hex("#F97316"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#EA580C"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#18120B"), border: hex("#F59E0B"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDE047"), tag_bg: hex("#F59E0B"), tag_text: hex("#451A03"),
            room_bg: hex("#D97706"), room_text: hex("#FFFFFF"),
        },
    },
    // 9. Rose
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#BE123C"), subj_text: hex("#FFFFFF"),
            accent: hex("#FB7185"), tag_bg: hex("#BE123C"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#BE123C"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#FB7185"), subj_text: hex("#F1F5F9"),
            accent: hex("#FECDD3"), tag_bg: hex("#FB7185"), tag_text: hex("#4C0519"),
            room_bg: hex("#FB7185"), room_text: hex("#4C0519"),
        },
        lab: CardColorSet {
            bg: hex("#1A0E18"), border: hex("#F43F5E"), subj_text: hex("#FFFFFF"),
            accent: hex("#FDA4AF"), tag_bg: hex("#F43F5E"), tag_text: hex("#4C0519"),
            room_bg: hex("#E11D48"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#180F22"), border: hex("#C084FC"), subj_text: hex("#FFFFFF"),
            accent: hex("#E9D5FF"), tag_bg: hex("#C084FC"), tag_text: hex("#2E1065"),
            room_bg: hex("#9333EA"), room_text: hex("#FFFFFF"),
        },
    },
    // 10. Lime Chartreuse
    SubjectPalette {
        lecture: CardColorSet {
            bg: hex("#0F172A"), border: hex("#4D7C0F"), subj_text: hex("#FFFFFF"),
            accent: hex("#A3E635"), tag_bg: hex("#4D7C0F"), tag_text: hex("#FFFFFF"),
            room_bg: hex("#4D7C0F"), room_text: hex("#FFFFFF"),
        },
        seminar: CardColorSet {
            bg: hex("#1E293B"), border: hex("#A3E635"), subj_text: hex("#F1F5F9"),
            accent: hex("#ECFCCB"), tag_bg: hex("#A3E635"), tag_text: hex("#14532D"),
            room_bg: hex("#A3E635"), room_text: hex("#14532D"),
        },
        lab: CardColorSet {
            bg: hex("#121A0F"), border: hex("#84CC16"), subj_text: hex("#FFFFFF"),
            accent: hex("#D9F99D"), tag_bg: hex("#84CC16"), tag_text: hex("#14532D"),
            room_bg: hex("#65A30D"), room_text: hex("#FFFFFF"),
        },
        practice: CardColorSet {
            bg: hex("#0F1A14"), border: hex("#10B981"), subj_text: hex("#FFFFFF"),
            accent: hex("#6EE7B7"), tag_bg: hex("#10B981"), tag_text: hex("#022C22"),
            room_bg: hex("#059669"), room_text: hex("#FFFFFF"),
        },
    },
];

pub static THEME_DARK: ThemeConfig = ThemeConfig {
    is_light: false,
    canvas_bg: hex("#0B0F19"),
    title_bar_bg: hex("#111827"),
    title_text_color: hex("#FFFFFF"),
    title_accent_bar: hex("#38BDF8"),
    badge_bg: hex("#38BDF8"),
    badge_text: hex("#082F49"),
    time_color: hex("#F1F5F9"),
    day_text_color: hex("#FFFFFF"),
    col_bg1: hex("#0F172A"),
    col_bg2: hex("#141E33"),
    border_divider: hex("#1E293B"),
    palettes: &FRESH_SLATE_PALETTES,
};

pub static THEME_LIGHT: ThemeConfig = ThemeConfig {
    is_light: true,
    canvas_bg: hex("#F8FAFC"),
    title_bar_bg: hex("#0F172A"),
    title_text_color: hex("#FFFFFF"),
    title_accent_bar: hex("#2563EB"),
    badge_bg: hex("#2563EB"),
    badge_text: hex("#FFFFFF"),
    time_color: hex("#334155"),
    day_text_color: hex("#0F172A"),
    col_bg1: hex("#FFFFFF"),
    col_bg2: hex("#F1F5F9"),
    border_divider: hex("#CBD5E1"),
    palettes: &CLEAN_AIR_LIGHT_PALETTES,
};

pub static THEME_VIBRANT: ThemeConfig = ThemeConfig {
    is_light: false,
    canvas_bg: hex("#0A0E1A"),
    title_bar_bg: hex("#0F172A"),
    title_text_color: hex("#FFFFFF"),
    title_accent_bar: hex("#22C55E"),
    badge_bg: hex("#22C55E"),
    badge_text: hex("#052E16"),
    time_color: hex("#F1F5F9"),
    day_text_color: hex("#FFFFFF"),
    col_bg1: hex("#0F172A"),
    col_bg2: hex("#131D31"),
    border_divider: hex("#1E293B"),
    palettes: &VIBRANT_TINT_PALETTES,
};

pub fn resolve_theme(name: &str) -> &'static ThemeConfig {
    match name {
        "light" => &THEME_LIGHT,
        "vibrant" => &THEME_VIBRANT,
        _ => &THEME_DARK,
    }
}

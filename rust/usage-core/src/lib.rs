#![forbid(unsafe_code)]

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Percentage {
    pub used_percent: f64,
    pub remaining: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DollarRow {
    pub used_percent: f64,
    pub remaining: f64,
    pub spent: f64,
}

pub fn percentage(value: f64) -> Option<Percentage> {
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    let used_percent = value.min(100.0);
    Some(Percentage {
        used_percent,
        remaining: (100.0 - used_percent).max(0.0),
    })
}

pub fn dollar_row(
    limit: f64,
    amount_remaining: f64,
    amount_used: f64,
    reported_percent: Option<f64>,
) -> Option<DollarRow> {
    if !limit.is_finite()
        || limit <= 0.0
        || !amount_remaining.is_finite()
        || amount_remaining < 0.0
        || !amount_used.is_finite()
        || amount_used < 0.0
    {
        return None;
    }
    let used_percent = match reported_percent {
        Some(value) if value.is_finite() && value >= 0.0 => value.min(100.0),
        Some(_) => return None,
        None => (1.0 - amount_remaining / limit) * 100.0,
    };
    Some(DollarRow {
        used_percent,
        remaining: if reported_percent.is_some() {
            (1.0 - used_percent / 100.0) * limit
        } else {
            amount_remaining
        },
        spent: if reported_percent.is_some() {
            (used_percent / 100.0) * limit
        } else {
            amount_used
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_percentage_and_keeps_remaining_non_negative() {
        assert_eq!(
            percentage(125.0),
            Some(Percentage {
                used_percent: 100.0,
                remaining: 0.0,
            })
        );
        assert_eq!(percentage(-1.0), None);
    }

    #[test]
    fn normalizes_dollar_amounts_and_reported_percentages() {
        assert_eq!(
            dollar_row(50.0, 37.5, 12.5, None),
            Some(DollarRow {
                used_percent: 25.0,
                remaining: 37.5,
                spent: 12.5,
            })
        );
        assert_eq!(
            dollar_row(50.0, 37.5, 12.5, Some(48.44)),
            Some(DollarRow {
                used_percent: 48.44,
                remaining: 25.78,
                spent: 24.22,
            })
        );
    }
}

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

#[derive(Clone, Debug, PartialEq)]
pub struct RollupRow {
    pub provider: String,
    pub tokens: f64,
    pub cached: f64,
    pub cost: f64,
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

pub fn provider_rollup(rows: &[RollupRow]) -> Vec<RollupRow> {
    let mut totals: Vec<RollupRow> = Vec::new();
    for row in rows {
        if let Some(total) = totals
            .iter_mut()
            .find(|total| total.provider == row.provider)
        {
            total.tokens += row.tokens;
            total.cached += row.cached;
            total.cost += row.cost;
        } else {
            totals.push(row.clone());
        }
    }
    totals.sort_by(|left, right| {
        right
            .tokens
            .partial_cmp(&left.tokens)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    totals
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

    #[test]
    fn rolls_up_providers_in_descending_token_order() {
        let rows = provider_rollup(&[
            RollupRow {
                provider: "b".into(),
                tokens: 10.0,
                cached: 2.0,
                cost: 0.5,
            },
            RollupRow {
                provider: "a".into(),
                tokens: 20.0,
                cached: 3.0,
                cost: 0.25,
            },
            RollupRow {
                provider: "b".into(),
                tokens: 5.0,
                cached: 1.0,
                cost: 0.125,
            },
        ]);
        assert_eq!(rows[0].provider, "a");
        assert_eq!(
            rows[1],
            RollupRow {
                provider: "b".into(),
                tokens: 15.0,
                cached: 3.0,
                cost: 0.625,
            }
        );
    }
}

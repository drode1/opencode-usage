#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use usage_core::{dollar_row, percentage, provider_rollup, DollarRow, RollupRow};

const PROTOCOL: &str = "v1";
const MAX_ROWS: usize = 4096;

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let response = match line {
            Ok(line) => handle_request(&line),
            Err(_) => error_response("invalid UTF-8 request"),
        };
        let _ = writeln!(stdout, "{response}");
        let _ = stdout.flush();
    }
}

fn handle_request(line: &str) -> String {
    let mut fields = line.split('\t');
    if fields.next() != Some(PROTOCOL) {
        return error_response("unsupported protocol");
    }
    match fields.next() {
        Some("percentage") => percentage_request(fields),
        Some("dollar-row") => dollar_request(fields),
        Some("rollup") => rollup_request(fields),
        Some(_) => error_response("unsupported command"),
        None => error_response("missing command"),
    }
}

fn percentage_request<'a>(mut fields: impl Iterator<Item = &'a str>) -> String {
    let Some(value) = parse_f64(fields.next()) else {
        return error_response("invalid percentage value");
    };
    if fields.next().is_some() {
        return error_response("unexpected percentage fields");
    }
    match percentage(value) {
        Some(value) => ok_response(
            "percentage",
            &[
                &value.used_percent.to_string(),
                &value.remaining.to_string(),
            ],
        ),
        None => error_response("percentage value is out of range"),
    }
}

fn dollar_request<'a>(mut fields: impl Iterator<Item = &'a str>) -> String {
    let (Some(limit), Some(remaining), Some(used), Some(reported)) = (
        parse_f64(fields.next()),
        parse_f64(fields.next()),
        parse_f64(fields.next()),
        parse_optional_f64(fields.next()),
    ) else {
        return error_response("invalid dollar-row fields");
    };
    if fields.next().is_some() {
        return error_response("unexpected dollar-row fields");
    }
    match dollar_row(limit, remaining, used, reported) {
        Some(value) => dollar_response("dollar-row", value),
        None => error_response("dollar-row values are out of range"),
    }
}

fn rollup_request<'a>(mut fields: impl Iterator<Item = &'a str>) -> String {
    let Some(count) = parse_usize(fields.next()) else {
        return error_response("invalid rollup count");
    };
    if count > MAX_ROWS {
        return error_response("rollup count is too large");
    }
    let mut rows = Vec::with_capacity(count);
    for _ in 0..count {
        let (Some(provider), Some(tokens), Some(cached), Some(cost)) = (
            fields.next().and_then(decode_hex),
            fields.next().and_then(parse_f64_str),
            fields.next().and_then(parse_f64_str),
            fields.next().and_then(parse_f64_str),
        ) else {
            return error_response("invalid rollup row");
        };
        rows.push(RollupRow {
            provider,
            tokens,
            cached,
            cost,
        });
    }
    if fields.next().is_some() {
        return error_response("unexpected rollup fields");
    }
    let totals = provider_rollup(&rows);
    let mut values = vec![totals.len().to_string()];
    for row in totals {
        values.push(encode_hex(&row.provider));
        values.push(row.tokens.to_string());
        values.push(row.cached.to_string());
        values.push(row.cost.to_string());
    }
    ok_response(
        "rollup",
        &values.iter().map(String::as_str).collect::<Vec<_>>(),
    )
}

fn parse_f64(value: Option<&str>) -> Option<f64> {
    parse_f64_str(value?)
}

fn parse_f64_str(value: &str) -> Option<f64> {
    let value: f64 = value.parse().ok()?;
    value.is_finite().then_some(value)
}

fn parse_optional_f64(value: Option<&str>) -> Option<Option<f64>> {
    match value {
        Some("-") => Some(None),
        Some(value) => parse_f64_str(value).map(Some),
        None => None,
    }
}

fn parse_usize(value: Option<&str>) -> Option<usize> {
    value?.parse().ok()
}

fn decode_hex(value: &str) -> Option<String> {
    if !value.len().is_multiple_of(2) {
        return None;
    }
    let bytes = value
        .as_bytes()
        .chunks(2)
        .map(|pair| {
            let high = (pair[0] as char).to_digit(16)?;
            let low = (pair[1] as char).to_digit(16)?;
            Some((high * 16 + low) as u8)
        })
        .collect::<Option<Vec<_>>>()?;
    String::from_utf8(bytes).ok()
}

fn encode_hex(value: &str) -> String {
    value
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn ok_response(command: &str, fields: &[&str]) -> String {
    format!("{PROTOCOL}\tok\t{command}\t{}", fields.join("\t"))
}

fn dollar_response(command: &str, value: DollarRow) -> String {
    ok_response(
        command,
        &[
            &value.used_percent.to_string(),
            &value.remaining.to_string(),
            &value.spent.to_string(),
        ],
    )
}

fn error_response(message: &str) -> String {
    format!("{PROTOCOL}\terror\t{message}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_dispatches_percentage_request() {
        assert_eq!(
            handle_request("v1\tpercentage\t125"),
            "v1\tok\tpercentage\t100\t0"
        );
    }

    #[test]
    fn protocol_dispatches_rollup_request() {
        assert_eq!(
            handle_request("v1\trollup\t2\t61\t10\t2\t1\t62\t20\t3\t2"),
            "v1\tok\trollup\t2\t62\t20\t3\t2\t61\t10\t2\t1"
        );
    }
}

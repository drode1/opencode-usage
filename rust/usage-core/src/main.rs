#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use usage_core::{DollarRow, dollar_row, percentage};

const PROTOCOL: &str = "v1";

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
}

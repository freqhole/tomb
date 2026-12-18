use serde_json::Value;

/// serialize a json value as RFC 8785 canonical json.
pub fn canonical_json(value: &Value) -> Result<String, serde_json::Error> {
    let mut output = String::new();
    write_value(value, &mut output)?;
    Ok(output)
}

fn write_value(value: &Value, output: &mut String) -> Result<(), serde_json::Error> {
    match value {
        Value::Null => output.push_str("null"),
        Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        Value::Number(value) => output.push_str(&canonical_number(value)),
        Value::String(value) => output.push_str(&serde_json::to_string(value)?),
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_value(value, output)?;
            }
            output.push(']');
        }
        Value::Object(values) => {
            let mut keys: Vec<_> = values.keys().collect();
            keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
            output.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key)?);
                output.push(':');
                write_value(&values[key], output)?;
            }
            output.push('}');
        }
    }
    Ok(())
}

fn canonical_number(number: &serde_json::Number) -> String {
    let value = number
        .as_f64()
        .expect("serde_json numbers always fit in finite f64 after conversion");
    if value == 0.0 {
        return "0".into();
    }

    let negative = value.is_sign_negative();
    let shortest = format!("{:e}", value.abs());
    let (mantissa, exponent) = shortest
        .split_once('e')
        .expect("exponential formatting includes an exponent");
    let exponent: i32 = exponent.parse().expect("formatted exponent is an integer");
    let digits: String = mantissa.chars().filter(|ch| *ch != '.').collect();
    let k = digits.len() as i32;
    let n = exponent + 1;
    let mut result = String::new();
    if negative {
        result.push('-');
    }

    if k <= n && n <= 21 {
        result.push_str(&digits);
        result.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        result.push_str(&digits[..split]);
        result.push('.');
        result.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        result.push_str("0.");
        result.extend(std::iter::repeat_n('0', (-n) as usize));
        result.push_str(&digits);
    } else {
        result.push(digits.as_bytes()[0] as char);
        if digits.len() > 1 {
            result.push('.');
            result.push_str(&digits[1..]);
        }
        let scientific_exponent = n - 1;
        result.push('e');
        if scientific_exponent >= 0 {
            result.push('+');
        }
        result.push_str(&scientific_exponent.to_string());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ecmascript_number_boundaries() {
        for (input, expected) in [
            ("-0", "0"),
            ("1e20", "100000000000000000000"),
            ("1e21", "1e+21"),
            ("1e-6", "0.000001"),
            ("1e-7", "1e-7"),
            ("1.5e300", "1.5e+300"),
            ("18446744073709551615", "18446744073709552000"),
        ] {
            let value: Value = serde_json::from_str(input).unwrap();
            assert_eq!(canonical_json(&value).unwrap(), expected, "{input}");
        }
    }

    #[test]
    fn orders_keys_as_utf16_and_handles_deep_values_and_escaping() {
        let value: Value = serde_json::from_str(r#"{"\uffff":1,"\ud83d\ude00":2}"#).unwrap();
        assert_eq!(canonical_json(&value).unwrap(), r#"{"😀":2,"￿":1}"#);
        let mut nested = Value::Null;
        for _ in 0..50 {
            nested = Value::Array(vec![nested]);
        }
        assert_eq!(canonical_json(&nested).unwrap().len(), 104);
        let escaped: Value =
            serde_json::from_str(r#"{"s":"a\"b\\c\b\f\n\r\t\u0001\u001f"}"#).unwrap();
        assert_eq!(
            canonical_json(&escaped).unwrap(),
            r#"{"s":"a\"b\\c\b\f\n\r\t\u0001\u001f"}"#
        );
        let escaped_key: Value = serde_json::from_str(r#"{"a\"b":1}"#).unwrap();
        assert_eq!(canonical_json(&escaped_key).unwrap(), r#"{"a\"b":1}"#);
    }
}

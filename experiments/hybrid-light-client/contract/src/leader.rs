//! The lottery threshold is a ledger rule. The host only verifies the VRF.
//! Match cardano-ledger's Fixed E34 rounding, including floor on negatives.
use crate::{blocks::hash, check, invalid};
use cosmwasm_std::StdResult;
use num_bigint::BigUint as Nat;

const ONE: u128 = 10_000_000_000_000_000_000_000_000_000_000_000;
const EPSILON: u64 = 10_000_000_000;
const LIMIT: u64 = 1000;

fn power(base: &Nat, n: u32) -> Nat {
    match n {
        0 => Nat::from(ONE),
        n if n % 2 == 0 => {
            let half = power(base, n / 2);
            &half * &half / ONE
        }
        _ => base * power(base, n - 1) / ONE,
    }
}

// -ln(1-f). Compute this once per replay. The f=1 case is unconditional.
pub fn coefficient(num: u64, den: u64) -> StdResult<Option<Nat>> {
    if num == den {
        return Ok(None);
    }
    let one = Nat::from(ONE);
    let x = &one - &one * num / den;
    let mut e = one.clone();
    let mut term = one.clone();
    for i in 1..LIMIT {
        term /= i;
        if term < Nat::from(EPSILON) {
            break;
        }
        e += &term
    }
    // With u64 inputs, 1-f >= 2^-64. The exponent must lie in [-64,0).
    let inverse = |n| &one * &one / power(&e, n);
    let (mut lo, mut hi) = (0, 64);
    while lo + 1 < hi {
        let mid = (lo + hi) / 2;
        if inverse(mid) > x {
            lo = mid
        } else {
            hi = mid
        }
    }
    let divisor = inverse(hi);
    check(
        divisor != Nat::default() && divisor <= x,
        "invalid logarithm range",
    )?;
    let fraction = x * &one / divisor - &one;
    let (mut a, mut b, mut c, mut d) = (one.clone(), Nat::default(), Nat::default(), one.clone());
    let mut last = None;
    for i in 0..=LIMIT {
        let factor = i.div_ceil(2).max(1);
        let an = &fraction * (factor * factor);
        (a, c) = (c.clone(), &c * (i + 1) + &an * &a / ONE);
        (b, d) = (d.clone(), &d * (i + 1) + an * &b / ONE);
        let y = &c * &one / &d;
        if i == LIMIT
            || last
                .as_ref()
                .is_some_and(|prev: &Nat| prev.max(&y) - prev.min(&y) < Nat::from(EPSILON))
        {
            let upper = one * hi;
            check(upper >= y, "invalid active slot logarithm")?;
            return Ok(Some(upper - y));
        }
        last = Some(y)
    }
    Err(invalid("logarithm did not converge"))
}

pub fn eligible(output: &[u8], stake: u64, total: u64, coefficient: Option<&Nat>) -> bool {
    let Some(log) = coefficient else { return true };
    let value = hash(&[b"L".as_slice(), output].concat());
    compare(Nat::from_bytes_be(&value), stake, total, log)
}

fn compare(value: Nat, stake: u64, total: u64, log: &Nat) -> bool {
    let one = Nat::from(ONE);
    let max = Nat::from(1u8) << 256usize;
    let reciprocal = &max * &one / (&max - value);
    // -(sigma * ln(1-f)) negates *after* flooring the negative product.
    let exponent = (&one * stake / total * log + (ONE - 1)) / ONE;
    let mut sum = one;
    let mut term = exponent.clone();
    for i in 2..=LIMIT + 1 {
        sum += &term;
        term = term * &exponent / ONE / i;
        let bound = &term * 3u32;
        if reciprocal >= &sum + &bound {
            return false;
        }
        if &reciprocal + bound < sum {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ledger_rounding() {
        for (n, d, want) in [
            (1, 20, "512932943875505334261962382072846"),
            (1, 4, "2876820724517809274392188808427957"),
            (1, 2, "6931471805599453094172321354910343"),
            (999, 1000, "69077552789821370520539745376002385"),
        ] {
            assert_eq!(coefficient(n, d).unwrap().unwrap().to_string(), want)
        }
    }
    #[test]
    fn adjacent_leader_values() {
        let log = coefficient(1, 20).unwrap().unwrap();
        for (den, last) in [
            (
                1,
                "5789604461865809771178559585453480198369100028462394554171107519592419624996",
            ),
            (
                2,
                "2931921182127356605124805567179037765694055864783790725199616097393573858374",
            ),
            (
                100,
                "59378347352865455582606810972490071285536333355677752233003202029151775518",
            ),
        ] {
            let n: Nat = last.parse().unwrap();
            assert!(compare(n.clone(), 1, den, &log));
            assert!(!compare(n + 1u32, 1, den, &log));
        }
    }
}

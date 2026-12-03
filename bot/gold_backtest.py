"""Offline, exploratory M5 XAUUSD backtest using MT5 M1 bid bars."""

import argparse
import csv
import math
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path


MINUTE = timedelta(minutes=1)
MAX_HOLD = timedelta(hours=12)


@dataclass(frozen=True)
class Bar:
    time: datetime
    open: float
    high: float
    low: float
    close: float
    spread: int


def load_bars(path):
    bars = []
    with open(path, newline="", encoding="utf-8-sig") as file:
        reader = csv.DictReader(file, delimiter="\t")
        required = {"<DATE>", "<TIME>", "<OPEN>", "<HIGH>", "<LOW>", "<CLOSE>", "<SPREAD>"}
        if not required.issubset(reader.fieldnames or []):
            raise ValueError("Expected MT5 tab-separated OHLC and spread columns")
        for line, row in enumerate(reader, 2):
            try:
                time = datetime.strptime(row["<DATE>"] + " " + row["<TIME>"], "%Y.%m.%d %H:%M:%S")
                o, h, l, c = (float(row[key]) for key in ("<OPEN>", "<HIGH>", "<LOW>", "<CLOSE>"))
                spread = int(row["<SPREAD>"])
                if (time.second or time.microsecond or not all(math.isfinite(x) and x > 0 for x in (o, h, l, c))
                    or h < max(o, c) or l > min(o, c) or h < l or spread < 0):
                    raise ValueError("invalid bar")
                if bars and time <= bars[-1].time:
                    raise ValueError("timestamps not strictly increasing")
                bars.append(Bar(time, o, h, l, c, spread))
            except (KeyError, ValueError) as error:
                raise ValueError(f"Invalid data at line {line}: {error}") from error
    if not bars:
        raise ValueError("No price bars")
    return bars


def aggregate_m5(bars):
    groups = []
    group = []
    for bar in bars:
        start = bar.time.replace(minute=bar.time.minute // 5 * 5, second=0, microsecond=0)
        if group and group[0].time.replace(minute=group[0].time.minute // 5 * 5) != start:
            groups.append(group)
            group = []
        group.append(bar)
    if group:
        groups.append(group)
    result = []
    for group in groups:
        first = group[0].time
        if len(group) != 5 or first.minute % 5 or any(group[i].time != first + i * MINUTE for i in range(5)):
            continue
        result.append(Bar(first, group[0].open, max(b.high for b in group), min(b.low for b in group), group[-1].close, group[-1].spread))
    return result


def candidates(bars):
    """Return setups only after a fully closed M5 bar; restart after gaps."""
    setups = {}
    fast = mid = slow = atr = None
    previous = None
    count = 0
    ranges = []
    for bar in aggregate_m5(bars):
        if previous is None or bar.time != previous.time + timedelta(minutes=5):
            fast = mid = slow = atr = None
            previous = None
            count = 0
            ranges = []
        count += 1
        fast = bar.close if fast is None else fast + 2 / 21 * (bar.close - fast)
        mid = bar.close if mid is None else mid + 2 / 51 * (bar.close - mid)
        slow = bar.close if slow is None else slow + 2 / 201 * (bar.close - slow)
        tr = bar.high - bar.low if previous is None else max(bar.high - bar.low, abs(bar.high - previous.close), abs(bar.low - previous.close))
        if atr is None:
            ranges.append(tr)
            if len(ranges) == 14:
                atr = sum(ranges) / 14
        else:
            atr = (atr * 13 + tr) / 14
        if previous and count >= 200 and atr and atr > 0:
            if fast > mid > slow and bar.low <= fast < bar.close and bar.close > bar.open and bar.close > previous.high:
                setups[bar.time + timedelta(minutes=5)] = ("LONG", min(bar.low, previous.low) - 0.2 * atr, atr)
            elif fast < mid < slow and bar.high >= fast > bar.close and bar.close < bar.open and bar.close < previous.low:
                setups[bar.time + timedelta(minutes=5)] = ("SHORT", max(bar.high, previous.high) + 0.2 * atr, atr)
        previous = bar
    return setups


def confirmed_pivots(bars, length=5):
    if len(bars) < 2 * length + 1:
        return None, None
    window = bars[-(2 * length + 1):]
    middle = window[length]
    others = window[:length] + window[length + 1:]
    return (middle.high if all(middle.high > bar.high for bar in others) else None,
            middle.low if all(middle.low < bar.low for bar in others) else None)


def price_action_setups(bars, interval=timedelta(minutes=5), stop_model="sweep"):
    """Confirmed sweep, displacement and later FVG retest; all timestamps are bar-close based."""
    if stop_model not in ("sweep", "retest"):
        raise ValueError("Unknown stop model")
    setups = {}
    recent = []
    high = low = atr = None
    previous = None
    ranges = []
    direction = sweep_index = extreme = zone = zone_index = None
    shifted = False
    for index, bar in enumerate(bars):
        if previous is None or bar.time != previous.time + interval:
            recent = []
            high = low = atr = None
            previous = None
            ranges = []
            direction = sweep_index = extreme = zone = zone_index = None
            shifted = False
        recent.append(bar)
        recent = recent[-11:]
        pivot_high, pivot_low = confirmed_pivots(recent)
        if pivot_high is not None:
            high = pivot_high
        if pivot_low is not None:
            low = pivot_low
        tr = bar.high - bar.low if previous is None else max(bar.high - bar.low, abs(bar.high - previous.close), abs(bar.low - previous.close))
        if atr is None:
            ranges.append(tr)
            if len(ranges) == 14:
                atr = sum(ranges) / 14
        else:
            atr = (atr * 13 + tr) / 14
        if direction is not None and index - sweep_index > 15:
            direction = sweep_index = extreme = zone = zone_index = None
            shifted = False
        bull = low is not None and bar.low < low and bar.close > low
        bear = high is not None and bar.high > high and bar.close < high
        if bull or bear:
            direction = None if bull and bear else ("LONG" if bull else "SHORT")
            sweep_index = index if direction else None
            extreme = (bar.low if bull else bar.high) if direction else None
            shifted = False
            zone = zone_index = None
        if direction and atr and index > sweep_index and not shifted:
            body = abs(bar.close - bar.open)
            if direction == "LONG" and high is not None and bar.close > high and bar.close > bar.open and body >= 0.8 * atr:
                shifted = True
            elif direction == "SHORT" and low is not None and bar.close < low and bar.close < bar.open and body >= 0.8 * atr:
                shifted = True
        if shifted and zone is None and len(recent) >= 3:
            two_ago = recent[-3]
            if direction == "LONG" and bar.low > two_ago.high:
                zone, zone_index = (two_ago.high, bar.low), index
            elif direction == "SHORT" and bar.high < two_ago.low:
                zone, zone_index = (bar.high, two_ago.low), index
        if zone and index > zone_index:
            bottom, top = zone
            overlaps = bar.low <= top and bar.high >= bottom
            rejected = (bar.close > bottom and bar.close > bar.open) if direction == "LONG" else (bar.close < top and bar.close < bar.open)
            if overlaps and rejected:
                reference = extreme if stop_model == "sweep" else (bar.low if direction == "LONG" else bar.high)
                stop = reference - 0.2 * atr if direction == "LONG" else reference + 0.2 * atr
                setups[bar.time + interval] = (direction, stop, atr)
                direction = sweep_index = extreme = zone = zone_index = None
                shifted = False
        previous = bar
    return setups


def filter_m1_by_m5_ema(setups, m5_bars):
    """Keep M1 entries aligned with 9/21 EMA on completed, contiguous M5 bars."""
    filtered = {}
    fast = slow = None
    previous = None
    count = 0
    index = 0
    interval = timedelta(minutes=5)
    for entry_time, setup in sorted(setups.items()):
        while index < len(m5_bars) and m5_bars[index].time + interval <= entry_time:
            bar = m5_bars[index]
            if previous is None or bar.time != previous + interval:
                fast = slow = None
                count = 0
            fast = bar.close if fast is None else fast + 2 / 10 * (bar.close - fast)
            slow = bar.close if slow is None else slow + 2 / 22 * (bar.close - slow)
            count += 1
            previous = bar.time
            index += 1
        if (count >= 21 and previous is not None
                and entry_time < previous + 2 * interval
                and ((setup[0] == "LONG" and fast > slow) or (setup[0] == "SHORT" and fast < slow))):
            filtered[entry_time] = setup
    return filtered


def open_trade(setup, bar, point, slippage):
    side, stop, atr = setup
    spread = bar.spread * point
    entry = bar.open + spread + slippage if side == "LONG" else bar.open - slippage
    risk = entry - stop if side == "LONG" else stop - entry
    if risk <= 2 * (spread + 2 * slippage) or risk > 3 * atr:
        return None
    return {"side": side, "entry": entry, "stop": stop, "risk": risk, "opened": bar.time,
            "targets": [entry + risk * i * (1 if side == "LONG" else -1) for i in range(1, 6)],
            "filled": 0, "realized": 0.0}


def exit_at(trade, price, fraction, slippage):
    direction = 1 if trade["side"] == "LONG" else -1
    execution = price - direction * slippage
    trade["realized"] += fraction * direction * (execution - trade["entry"]) / trade["risk"]


def advance_trade(trade, bar, point, slippage):
    """Conservatively resolve ambiguous M1 bars; stops take priority."""
    long = trade["side"] == "LONG"
    spread = bar.spread * point
    stop = trade["entry"] if trade["filled"] else trade["stop"]
    opened = bar.open if long else bar.open + spread
    adverse = bar.low if long else bar.high + spread
    favorable = bar.high if long else bar.low + spread
    if (long and opened <= stop) or (not long and opened >= stop):
        exit_at(trade, opened, (5 - trade["filled"]) / 5, slippage)
        return "stop"
    if bar.time - trade["opened"] >= MAX_HOLD:
        exit_at(trade, opened, (5 - trade["filled"]) / 5, slippage)
        return "timeout"
    if (long and adverse <= stop) or (not long and adverse >= stop):
        exit_at(trade, stop, (5 - trade["filled"]) / 5, slippage)
        return "stop"
    while trade["filled"] < 5:
        target = trade["targets"][trade["filled"]]
        if not (favorable >= target if long else favorable <= target):
            break
        exit_at(trade, target, 0.2, slippage)
        trade["filled"] += 1
        if trade["filled"] == 1 and (adverse <= trade["entry"] if long else adverse >= trade["entry"]):
            exit_at(trade, trade["entry"], 0.8, slippage)
            return "breakeven"
    return "targets" if trade["filled"] == 5 else None


def advance_single_target_trade(trade, bar, point, slippage):
    """Approximate a single 1.5R exit, resolving ambiguous candles stop-first."""
    long = trade["side"] == "LONG"
    spread = bar.spread * point
    opened = bar.open if long else bar.open + spread
    adverse = bar.low if long else bar.high + spread
    favorable = bar.high if long else bar.low + spread
    stop = trade["stop"]
    target = trade["entry"] + (1 if long else -1) * 1.5 * trade["risk"]
    if (long and opened <= stop) or (not long and opened >= stop):
        exit_at(trade, opened, 1, slippage)
        return "stop"
    if bar.time - trade["opened"] >= MAX_HOLD:
        exit_at(trade, opened, 1, slippage)
        return "timeout"
    if (long and adverse <= stop) or (not long and adverse >= stop):
        exit_at(trade, stop, 1, slippage)
        return "stop"
    if (long and favorable >= target) or (not long and favorable <= target):
        exit_at(trade, target, 1, slippage)
        return "target"
    return None


def backtest(bars, point=0.01, slippage=0.05, strategy="ema", timeframe="M5", stop_model="sweep", trend_filter="none",
             exit_model="partial", session_start=None, session_end=None):
    if point <= 0 or slippage < 0:
        raise ValueError("Point must be positive and slippage non-negative")
    if timeframe not in ("M1", "M5"):
        raise ValueError("Unknown timeframe")
    if trend_filter not in ("none", "m5-ema9-21"):
        raise ValueError("Unknown trend filter")
    if trend_filter != "none" and (strategy != "price-action" or timeframe != "M1"):
        raise ValueError("M5 EMA filter requires M1 price-action strategy")
    if exit_model not in ("partial", "single-1.5r"):
        raise ValueError("Unknown exit model")
    if ((session_start is None) != (session_end is None)
            or (session_start is not None and
                (not 0 <= session_start < session_end <= 24))):
        raise ValueError("Session must be a non-overnight interval in broker hours")
    if strategy == "ema":
        if timeframe != "M5" or stop_model != "sweep":
            raise ValueError("EMA strategy only supports M5 and its default stop")
        setups = candidates(bars)
    elif strategy == "price-action":
        interval = MINUTE if timeframe == "M1" else timedelta(minutes=5)
        setups = price_action_setups(bars if timeframe == "M1" else aggregate_m5(bars), interval, stop_model)
        if trend_filter == "m5-ema9-21":
            setups = filter_m1_by_m5_ema(setups, aggregate_m5(bars))
    else:
        raise ValueError("Unknown strategy")
    trade = None
    finished = []
    skipped = 0
    for bar in bars:
        in_session = (session_start is None
                      or session_start <= bar.time.hour < session_end)
        if trade is None and in_session and bar.time in setups:
            trade = open_trade(setups[bar.time], bar, point, slippage)
            if trade is None:
                skipped += 1
        if trade is not None:
            outcome = (advance_trade(trade, bar, point, slippage)
                       if exit_model == "partial"
                       else advance_single_target_trade(trade, bar, point, slippage))
            if outcome:
                finished.append({**trade, "closed": bar.time + MINUTE, "outcome": outcome})
                trade = None
    return finished, trade, skipped


def summarize(trades):
    if not trades:
        return {"trades": 0}
    equity = peak = max_drawdown = 0.0
    for trade in trades:
        equity += trade["realized"]
        peak = max(peak, equity)
        max_drawdown = max(max_drawdown, peak - equity)
    values = [t["realized"] for t in trades]
    return {"trades": len(values), "profitable_pct": round(100 * sum(v > 0 for v in values) / len(values), 1),
            "total_r": round(sum(values), 2), "average_r": round(sum(values) / len(values), 3),
            "max_drawdown_r": round(max_drawdown, 2)}


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=("Experimental single-position backtest, without hedging, position sizing, "
                "account risk limits, commission or swap. Gaps reset indicator warm-up."),
    )
    parser.add_argument("csv", type=Path)
    parser.add_argument("--point", type=float, default=0.01, help="Broker price increment per spread point")
    parser.add_argument("--slippage", type=float, default=0.05, help="Adverse USD per ounce on each execution")
    parser.add_argument("--strategy", choices=("ema", "price-action"), default="ema")
    parser.add_argument("--timeframe", choices=("M1", "M5"), default="M5", help="Price-action timeframe (EMA supports M5 only)")
    parser.add_argument("--stop-model", choices=("sweep", "retest"), default="sweep", help="Price-action stop beyond sweep or retest candle")
    parser.add_argument("--trend-filter", choices=("none", "m5-ema9-21"), default="none", help="M1 price-action trend filter")
    parser.add_argument("--exit-model", choices=("partial", "single-1.5r"), default="partial",
                        help="Five partial targets or one unhedged 1.5R target")
    parser.add_argument("--session-start", type=int, help="Entry session start, broker hour")
    parser.add_argument("--session-end", type=int, help="Entry session end, exclusive broker hour")
    args = parser.parse_args()
    if args.strategy == "ema" and (args.timeframe != "M5" or args.stop_model != "sweep"):
        parser.error("EMA strategy only supports M5 and its default stop")
    if args.trend_filter != "none" and (args.strategy != "price-action" or args.timeframe != "M1"):
        parser.error("M5 EMA filter requires M1 price-action strategy")
    bars = load_bars(args.csv)
    if ((args.session_start is None) != (args.session_end is None)
            or (args.session_start is not None
                and not 0 <= args.session_start < args.session_end <= 24)):
        parser.error("Provide valid non-overnight session start and end hours")
    trades, active, skipped = backtest(bars, args.point, args.slippage, args.strategy, args.timeframe, args.stop_model, args.trend_filter,
                                      args.exit_model, args.session_start, args.session_end)
    split = bars[0].time + (bars[-1].time - bars[0].time) * 0.7
    train = [t for t in trades if t["opened"] < split and t["closed"] <= split]
    later = [t for t in trades if t["opened"] >= split]
    crossing = len(trades) - len(train) - len(later)
    stop_label = args.stop_model if args.strategy == "price-action" else "EMA"
    print(f"Strategy: {args.strategy}; timeframe: {args.timeframe}; stop model: {stop_label}; trend filter: {args.trend_filter}; broker-time data: {bars[0].time} to {bars[-1].time}; M1 bars: {len(bars)}")
    print(f"Exit: {args.exit_model}; entry session: {args.session_start}-{args.session_end} broker time" if args.session_start is not None
          else f"Exit: {args.exit_model}; entry session: unrestricted")
    print("No hedging, lot progression, account risk limits, trailing, commission or swap are modeled.")
    print(f"Later segment starts: {split}; crossing trades excluded from split: {crossing}")
    print(f"Assumptions: point={args.point}, adverse slippage={args.slippage} USD/oz per execution; commissions not included")
    print("Earlier segment:", summarize(train))
    print("Later segment (exploratory, not an independent holdout):", summarize(later))
    print("Full period:", summarize(trades))
    print(f"Skipped entries: {skipped}; open at end: {bool(active)}")
    print("M1 bid bars and per-bar spread cannot reconstruct tick ordering or variable intrabar spreads.")


if __name__ == "__main__":
    main()

import csv
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from gold_backtest import Bar, advance_trade, advance_single_target_trade, aggregate_m5, backtest, candidates, confirmed_pivots, filter_m1_by_m5_ema, load_bars, open_trade, price_action_setups


START = datetime(2026, 8, 20)


class GoldBacktestTests(unittest.TestCase):
    def price_action_sequence(self):
        bars = [Bar(START + timedelta(minutes=5 * i), 100, 102, 98, 100, 2) for i in range(16)]
        bars[5] = Bar(bars[5].time, 100, 110, 98, 101, 2)
        bars[7] = Bar(bars[7].time, 100, 102, 90, 99, 2)
        bars.extend([
            Bar(START + timedelta(minutes=80), 96, 99, 89, 95, 2),
            Bar(START + timedelta(minutes=85), 104, 112, 103, 111, 2),
            Bar(START + timedelta(minutes=90), 102.2, 103, 101.8, 102.7, 2),
        ])
        return bars

    def test_pivot_is_confirmed_only_after_five_later_bars(self):
        bars = self.price_action_sequence()
        self.assertEqual(confirmed_pivots(bars[:10]), (None, None))
        self.assertEqual(confirmed_pivots(bars[:11])[0], 110)

    def test_price_action_waits_for_a_later_fvg_retest(self):
        bars = self.price_action_sequence()
        self.assertEqual(price_action_setups(bars[:18]), {})
        setups = price_action_setups(bars)
        self.assertEqual(list(setups), [START + timedelta(minutes=95)])
        self.assertEqual(setups[START + timedelta(minutes=95)][0], "LONG")
        self.assertLess(setups[START + timedelta(minutes=95)][1], 89)
        future = [Bar(START + timedelta(minutes=95 + 5 * i), 102, 104, 100, 103, 2) for i in range(6)]
        self.assertEqual(price_action_setups(bars + future)[START + timedelta(minutes=95)], setups[START + timedelta(minutes=95)])

    def test_short_price_action_is_symmetric(self):
        bars = self.price_action_sequence()
        mirrored = [Bar(b.time, 200 - b.open, 200 - b.low, 200 - b.high, 200 - b.close, b.spread) for b in bars]
        setups = price_action_setups(mirrored)
        self.assertEqual(list(setups), [START + timedelta(minutes=95)])
        self.assertEqual(setups[START + timedelta(minutes=95)][0], "SHORT")
        self.assertGreater(setups[START + timedelta(minutes=95)][1], 111)

    def test_m1_setup_uses_one_minute_bars_and_next_minute_entry(self):
        bars = [Bar(START + timedelta(minutes=i), b.open, b.high, b.low, b.close, b.spread)
                for i, b in enumerate(self.price_action_sequence())]
        self.assertEqual(price_action_setups(bars[:18], timedelta(minutes=1)), {})
        setups = price_action_setups(bars, timedelta(minutes=1))
        self.assertEqual(list(setups), [START + timedelta(minutes=19)])
        self.assertEqual(setups[START + timedelta(minutes=19)][0], "LONG")

    def test_m1_gap_resets_pending_setup(self):
        bars = [Bar(START + timedelta(minutes=i), b.open, b.high, b.low, b.close, b.spread)
                for i, b in enumerate(self.price_action_sequence())]
        last = bars[-1]
        bars[-1] = Bar(last.time + timedelta(minutes=1), last.open, last.high, last.low, last.close, last.spread)
        self.assertEqual(price_action_setups(bars, timedelta(minutes=1)), {})

    def test_retest_stop_uses_signal_candle_for_both_sides(self):
        bars = self.price_action_sequence()
        entry_time = START + timedelta(minutes=95)
        long_setup = price_action_setups(bars, stop_model="retest")[entry_time]
        self.assertAlmostEqual(long_setup[1], bars[-1].low - 0.2 * long_setup[2])
        self.assertGreater(long_setup[1], price_action_setups(bars)[entry_time][1])
        mirrored = [Bar(b.time, 200 - b.open, 200 - b.low, 200 - b.high, 200 - b.close, b.spread) for b in bars]
        short_setup = price_action_setups(mirrored, stop_model="retest")[entry_time]
        self.assertAlmostEqual(short_setup[1], mirrored[-1].high + 0.2 * short_setup[2])
        self.assertLess(short_setup[1], price_action_setups(mirrored)[entry_time][1])

    def test_m5_ema_filter_uses_only_closed_candles_and_requires_warmup(self):
        bars = [Bar(START + timedelta(minutes=5 * i), 100 + i, 101 + i, 99 + i, 100 + i, 2)
                for i in range(21)]
        bars.append(Bar(START + timedelta(minutes=105), 1, 2, 0.5, 1, 2))
        setup_long = ("LONG", 90, 2)
        setup_short = ("SHORT", 110, 2)
        setups = {START + timedelta(minutes=104): setup_long,
                  START + timedelta(minutes=105): setup_long,
                  START + timedelta(minutes=109): setup_long,
                  START + timedelta(minutes=110): setup_short}
        result = filter_m1_by_m5_ema(setups, bars)
        self.assertEqual(list(result), [START + timedelta(minutes=i) for i in (105, 109, 110)])

    def test_m5_ema_filter_resets_after_gap(self):
        bars = [Bar(START + timedelta(minutes=5 * i), 100 + i, 101 + i, 99 + i, 100 + i, 2)
                for i in range(21)]
        bars.append(Bar(START + timedelta(minutes=110), 121, 122, 120, 121, 2))
        setups = {START + timedelta(minutes=i): ("LONG", 90, 2) for i in (105, 110, 115)}
        self.assertEqual(list(filter_m1_by_m5_ema(setups, bars)), [START + timedelta(minutes=105)])

    def test_new_opposite_sweep_clears_the_old_fvg(self):
        bars = self.price_action_sequence()[:18]
        bars.append(Bar(START + timedelta(minutes=90), 111, 114, 108, 109, 2))
        bars.append(Bar(START + timedelta(minutes=95), 102.2, 103, 101.8, 102.7, 2))
        self.assertEqual(price_action_setups(bars), {})

    def test_gap_resets_pending_price_action_setup(self):
        bars = self.price_action_sequence()[:18]
        bars.append(Bar(START + timedelta(minutes=95), 102.2, 103, 101.8, 102.7, 2))
        self.assertEqual(price_action_setups(bars), {})

    def test_setup_expires_after_fifteen_bars(self):
        bars = self.price_action_sequence()[:17]
        for i in range(17, 32):
            bars.append(Bar(START + timedelta(minutes=5 * i), 104, 109, 100, 104, 2))
        bars.append(Bar(START + timedelta(minutes=160), 104, 112, 103, 111, 2))
        bars.append(Bar(START + timedelta(minutes=165), 102.2, 103, 101.8, 102.7, 2))
        self.assertEqual(price_action_setups(bars), {})

    def test_incomplete_m5_and_duplicate_m1_bars_are_not_accepted(self):
        bars = [Bar(START + timedelta(minutes=i), 100, 102, 99, 101, 2) for i in [0, 1, 3, 4, 5, 6, 7, 8, 9]]
        result = aggregate_m5(bars)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0].time, START + timedelta(minutes=5))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bars.csv"
            with path.open("w", newline="") as file:
                writer = csv.writer(file, delimiter="\t")
                writer.writerow(["<DATE>", "<TIME>", "<OPEN>", "<HIGH>", "<LOW>", "<CLOSE>", "<SPREAD>"])
                writer.writerows([["2026.08.20", "00:00:00", "100", "102", "99", "101", "2"]] * 2)
            with self.assertRaisesRegex(ValueError, "strictly increasing"):
                load_bars(path)

    def test_setup_only_exists_after_the_complete_signal_bar(self):
        bars = []
        for i in range(250):
            close = 100 + i * 0.1 + (0.3 if i == 249 else 0)
            low = close - 4 if i == 249 else close - 0.5
            for minute in range(5):
                bars.append(Bar(START + timedelta(minutes=5 * i + minute), close - 0.3, close + 0.2, low, close, 2))
        signal_time = START + timedelta(minutes=250 * 5)
        self.assertNotIn(signal_time, candidates(bars[:-1]))
        self.assertEqual(candidates(bars)[signal_time][0], "LONG")

    def test_stop_wins_if_target_and_stop_are_touched_in_same_minute(self):
        bar = Bar(START, 100, 103, 98, 101, 0)
        trade = open_trade(("LONG", 99, 1), bar, 0.01, 0)
        self.assertEqual(advance_trade(trade, bar, 0.01, 0), "stop")
        self.assertAlmostEqual(trade["realized"], -1)

    def test_tp1_and_breakeven_are_resolved_conservatively(self):
        bar = Bar(START, 100, 103, 100, 101, 0)
        trade = open_trade(("LONG", 99, 1), bar, 0.01, 0)
        self.assertEqual(advance_trade(trade, bar, 0.01, 0), "breakeven")
        self.assertEqual(trade["filled"], 1)
        self.assertAlmostEqual(trade["realized"], 0.2)

    def test_short_stops_include_spread_and_gap_price(self):
        trade = open_trade(("SHORT", 102, 2), Bar(START, 100, 100, 100, 100, 0), 0.01, 0)
        bar = Bar(START + timedelta(minutes=1), 102.5, 103, 101, 102, 20)
        self.assertEqual(advance_trade(trade, bar, 0.01, 0.05), "stop")
        self.assertAlmostEqual(trade["realized"], -(102.5 + 0.2 + 0.05 - 100) / 2)

    def test_timeout_executes_at_open_before_later_price_movements(self):
        trade = open_trade(("LONG", 99, 1), Bar(START, 100, 100, 100, 100, 0), 0.01, 0)
        bar = Bar(START + timedelta(hours=12), 100.5, 101, 98, 99, 0)
        self.assertEqual(advance_trade(trade, bar, 0.01, 0), "timeout")
        self.assertAlmostEqual(trade["realized"], 0.5)

    def test_single_target_stop_takes_priority_over_target(self):
        trade = open_trade(("LONG", 99, 1), Bar(START, 100, 100, 100, 100, 0), 0.01, 0)
        bar = Bar(START + timedelta(minutes=1), 100, 102, 98, 101, 0)
        self.assertEqual(advance_single_target_trade(trade, bar, 0.01, 0), "stop")
        self.assertAlmostEqual(trade["realized"], -1)

    def test_single_target_short_includes_spread(self):
        trade = open_trade(("SHORT", 102, 2), Bar(START, 100, 100, 100, 100, 0), 0.01, 0)
        bar = Bar(START + timedelta(minutes=1), 100, 100, 96, 97, 20)
        self.assertEqual(advance_single_target_trade(trade, bar, 0.01, 0), "target")
        self.assertAlmostEqual(trade["realized"], 1.5)

    def test_session_restricts_entry_hours(self):
        times = [START + timedelta(hours=h, minutes=m)
                 for h, m in [(6, 59), (7, 0), (21, 59), (22, 0)]]
        bars = [Bar(t, 100, 102, 100, 101, 0) for t in times]
        setups = {t: ("LONG", 99, 1) for t in times}
        with patch("gold_backtest.price_action_setups", return_value=setups):
            trades, active, skipped = backtest(
                bars, slippage=0, strategy="price-action", timeframe="M1",
                exit_model="single-1.5r", session_start=7, session_end=22)
        self.assertEqual([trade["opened"] for trade in trades], times[1:3])
        self.assertIsNone(active)
        self.assertEqual(skipped, 0)

    def test_open_trade_can_exit_after_session_end(self):
        start = START + timedelta(hours=21, minutes=59)
        bars = [Bar(start, 100, 100.5, 100, 100.2, 0),
                Bar(start + timedelta(minutes=1), 100.2, 102, 100, 101, 0)]
        with patch("gold_backtest.price_action_setups",
                   return_value={start: ("LONG", 99, 1)}):
            trades, active, _ = backtest(
                bars, slippage=0, strategy="price-action", timeframe="M1",
                exit_model="single-1.5r", session_start=7, session_end=22)
        self.assertEqual(len(trades), 1)
        self.assertEqual(trades[0]["outcome"], "target")
        self.assertIsNone(active)


if __name__ == "__main__":
    unittest.main()

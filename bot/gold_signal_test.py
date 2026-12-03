import calendar
import os
import random
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

from gold_backtest import Bar, aggregate_m5, filter_m1_by_m5_ema, load_bars, price_action_setups


HERE = Path(__file__).resolve().parent


class GoldSignalParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.runner = Path(cls.temp.name) / "runner"
        subprocess.run(["c++", "-std=c++11", "-Wall", "-Wextra", "-Werror",
                        str(HERE / "gold_signal_runner.cpp"), "-o", str(cls.runner)],
                       check=True)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def check_parity(self, bars):
        text = "".join(
            f"{calendar.timegm(b.time.timetuple())} {b.open} {b.high} {b.low} {b.close}\n"
            for b in bars
        )
        output = subprocess.run([str(self.runner)], input=text, text=True,
                                capture_output=True, check=True).stdout
        actual = {}
        for line in output.splitlines():
            timestamp, direction, stop, atr = line.split()
            actual[datetime.utcfromtimestamp(int(timestamp))] = (
                "LONG" if direction == "1" else "SHORT", float(stop), float(atr)
            )
        expected = filter_m1_by_m5_ema(
            price_action_setups(bars, timedelta(minutes=1)), aggregate_m5(bars)
        )
        self.assertEqual(list(actual), list(expected))
        for timestamp, (direction, stop, atr) in expected.items():
            self.assertEqual(actual[timestamp][0], direction)
            self.assertAlmostEqual(actual[timestamp][1], stop, places=8)
            self.assertAlmostEqual(actual[timestamp][2], atr, places=8)
        return len(actual)

    def test_seeded_series_with_gaps(self):
        rng = random.Random(219)
        start = datetime(2026, 8, 20)
        bars = []
        close = 2000.0
        for i in range(12000):
            opening = close
            close = opening + rng.uniform(-3, 3)
            bars.append(Bar(start + timedelta(minutes=i + (5 if i >= 6000 else 0)),
                            opening, max(opening, close) + rng.random(),
                            min(opening, close) - rng.random(), close, 0))
        self.assertGreater(self.check_parity(bars), 0)

    def test_broker_history_when_provided(self):
        path = os.environ.get("GOLD_HISTORY")
        if not path:
            self.skipTest("Set GOLD_HISTORY to an MT5 M1 export")
        self.assertGreater(self.check_parity(load_bars(path)), 0)


if __name__ == "__main__":
    unittest.main()

import sqlite3
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from unittest.mock import AsyncMock

from gold_backtest import Bar
from gold_demo import decode_trade, encode_trade, process_snapshot, read_snapshot, send_telegram


START = datetime(2026, 8, 20)
MINUTE = timedelta(minutes=1)


class GoldDemoTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("CREATE TABLE state (id INTEGER PRIMARY KEY, last_closed TEXT NOT NULL, active TEXT)")
        self.db.execute("CREATE TABLE events (id INTEGER PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL)")

    def tearDown(self):
        self.db.close()

    def bar(self, minute, low=100, high=100):
        return Bar(START + minute * MINUTE, 100, high, low, 100, 2)

    def test_startup_does_not_send_old_signals_and_new_signal_is_deduplicated(self):
        bars = [self.bar(0)]
        self.assertEqual(process_snapshot(self.db, bars, START + MINUTE, 100, 100.02, 0.01), [])
        bars.append(self.bar(1))
        current = START + 2 * MINUTE
        setup = {current: ("LONG", 98, 2)}
        with patch("gold_demo.price_action_setups", return_value=setup), \
             patch("gold_demo.filter_m1_by_m5_ema", return_value=setup):
            messages = process_snapshot(self.db, bars, current, 100, 100.02, 0.01)
            self.assertEqual(len(messages), 1)
            self.assertIn("DEMO ONLY", messages[0])
            self.assertEqual(process_snapshot(self.db, bars, current, 100, 100.02, 0.01), [])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM events").fetchone()[0], 1)
        active = decode_trade(self.db.execute("SELECT active FROM state").fetchone()[0])
        self.assertEqual(active["opened"], current)

    def test_active_position_blocks_new_entry_and_tracks_stop(self):
        bars = [self.bar(0)]
        process_snapshot(self.db, bars, START + MINUTE, 100, 100.02, 0.01)
        setup = {START + 2 * MINUTE: ("LONG", 98, 2)}
        with patch("gold_demo.price_action_setups", return_value=setup), \
             patch("gold_demo.filter_m1_by_m5_ema", return_value=setup):
            process_snapshot(self.db, bars + [self.bar(1)], START + 2 * MINUTE, 100, 100.02, 0.01)
            active = decode_trade(self.db.execute("SELECT active FROM state").fetchone()[0])
            active["notified"] = True
            self.db.execute("UPDATE state SET active = ?", (encode_trade(active),))
            self.assertEqual(process_snapshot(self.db, bars + [self.bar(1), self.bar(2)],
                                              START + 3 * MINUTE, 100, 100.02, 0.01), [])
            result = process_snapshot(self.db, bars + [self.bar(1), self.bar(2), self.bar(3, low=97)],
                                      START + 4 * MINUTE, 100, 100.02, 0.01)
        self.assertEqual(len(result), 1)
        self.assertIn("result: STOP", result[0])
        self.assertIsNone(self.db.execute("SELECT active FROM state").fetchone()[0])

    def test_stale_snapshot_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "spyder_gold_quote.tsv"
            path.write_text("invalid\n")
            with self.assertRaisesRegex(ValueError, "stale"):
                read_snapshot(Path(directory), time.time() + 60)

    def test_missing_position_history_stops_reconciliation(self):
        bars = [self.bar(0)]
        process_snapshot(self.db, bars, START + MINUTE, 100, 100.02, 0.01)
        setup = {START + 2 * MINUTE: ("LONG", 98, 2)}
        with patch("gold_demo.price_action_setups", return_value=setup), \
             patch("gold_demo.filter_m1_by_m5_ema", return_value=setup):
            process_snapshot(self.db, bars + [self.bar(1)], START + 2 * MINUTE, 100, 100.02, 0.01)
        with self.assertRaisesRegex(ValueError, "reconciliation"):
            process_snapshot(self.db, [self.bar(10)], START + 11 * MINUTE, 100, 100.02, 0.01)

    def test_unconfirmed_signal_does_not_publish_a_result(self):
        bars = [self.bar(0)]
        process_snapshot(self.db, bars, START + MINUTE, 100, 100.02, 0.01)
        setup = {START + 2 * MINUTE: ("LONG", 98, 2)}
        with patch("gold_demo.price_action_setups", return_value=setup), \
             patch("gold_demo.filter_m1_by_m5_ema", return_value=setup):
            process_snapshot(self.db, bars + [self.bar(1)], START + 2 * MINUTE, 100, 100.02, 0.01)
            result = process_snapshot(self.db, bars + [self.bar(1), self.bar(2, low=97)],
                                      START + 3 * MINUTE, 100, 100.02, 0.01)
        self.assertEqual(result, [])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM events").fetchone()[0], 1)


class TelegramDeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_confirms_delivered_message_and_does_not_retry_failure(self):
        client = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(id=1)),
                                 get_messages=AsyncMock(return_value=SimpleNamespace(message="demo")))
        self.assertTrue(await send_telegram(client, "channel", "demo"))
        client.send_message.side_effect = OSError("network")
        self.assertFalse(await send_telegram(client, "channel", "demo"))
        self.assertEqual(client.send_message.await_count, 2)


if __name__ == "__main__":
    unittest.main()

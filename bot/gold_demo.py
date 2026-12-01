"""Local, signal-only XAUUSD demo service fed by GoldDemoFeed.mq5."""

import argparse
import asyncio
import csv
import fcntl
import json
import math
import os
import sqlite3
import time
from datetime import datetime, timedelta
from pathlib import Path

from gold_backtest import Bar, advance_trade, aggregate_m5, filter_m1_by_m5_ema, load_bars, open_trade, price_action_setups


MINUTE = timedelta(minutes=1)
CHAT = "@Qunatcult"
SLIPPAGE = 0.05


def read_snapshot(directory, now):
    quote_path = directory / "spyder_gold_quote.tsv"
    if not 0 <= now - quote_path.stat().st_mtime <= 15:
        raise ValueError("MT5 quote is stale")
    with quote_path.open(newline="") as file:
        rows = list(csv.reader(file, delimiter="\t"))
    if len(rows) != 1 or len(rows[0]) != 6:
        raise ValueError("Invalid MT5 quote")
    symbol, current_text, tick_text, bid_text, ask_text, point_text = rows[0]
    current = datetime.strptime(current_text, "%Y.%m.%d %H:%M:%S")
    tick = datetime.strptime(tick_text, "%Y.%m.%d %H:%M:%S")
    bid, ask, point = map(float, (bid_text, ask_text, point_text))
    if (symbol != "XAUUSD" or current.second or not 0 <= (tick - current).total_seconds() <= 15
            or not all(math.isfinite(x) and x > 0 for x in (bid, ask, point)) or ask < bid):
        raise ValueError("Invalid MT5 quote")
    bars = load_bars(directory / "spyder_gold_bars.tsv")
    if len(bars) < 1500 or bars[-1].time + MINUTE != current:
        raise ValueError("Incomplete or mismatched MT5 history")
    if not any(b.time - a.time != MINUTE for a, b in zip(bars, bars[1:])):
        raise ValueError("History does not include an indicator reset")
    if not 0 <= time.time() - quote_path.stat().st_mtime <= 15:
        raise ValueError("MT5 quote became stale")
    return bars, current, bid, ask, point


def encode_trade(trade):
    return json.dumps({**trade, "opened": trade["opened"].isoformat()})


def decode_trade(raw):
    trade = json.loads(raw)
    trade["opened"] = datetime.fromisoformat(trade["opened"])
    return trade


async def send_telegram(client, channel, text):
    try:
        message = await asyncio.wait_for(client.send_message(channel, text, parse_mode=None), timeout=15)
        verified = await asyncio.wait_for(client.get_messages(channel, ids=message.id), timeout=15)
        return verified is not None and verified.message == text
    except Exception:
        return False


def format_signal(trade):
    icon = "🟢" if trade["side"] == "LONG" else "🔴"
    targets = "\n".join(f"🎯 TP{i}: {price:.2f}" for i, price in enumerate(trade["targets"], 1))
    return (
        f"🧪 DEMO ONLY — XAUUSD {trade['side']} {icon}\n"
        f"M1 price action · M5 EMA 9/21\n\n"
        f"Signal bar (broker time): {trade['opened']:%Y-%m-%d %H:%M}\n"
        f"Indicative entry: {trade['entry']:.2f}\n"
        f"SL: {trade['stop']:.2f}\n{targets}\n\n"
        "Sweep → structure break → FVG retest; M5 EMA trend aligned.\n"
        "Paper model: 20% each TP, move remaining SL to entry after TP1; 12h timeout if market open.\n"
        "Unproven experiment. No order placed; price can change before entry."
    )


def format_result(trade, outcome, closed):
    return (
        f"🧪 DEMO XAUUSD {trade['side']} result: {outcome.upper()}\n"
        f"Signal: {trade['opened']:%Y-%m-%d %H:%M}; model close: {closed:%Y-%m-%d %H:%M} (broker time)\n"
        f"Modelled result: {trade['realized']:+.2f}R; targets reached: {trade['filled']}/5.\n"
        "M1-bar estimate, not a broker fill or actual trading P&L."
    )


def process_snapshot(db, bars, current, bid, ask, point):
    """Persist state before returning messages, so a retry never duplicates a signal."""
    row = db.execute("SELECT last_closed, active FROM state WHERE id = 1").fetchone()
    latest = bars[-1].time
    if row is None:
        with db:
            db.execute("INSERT INTO state VALUES (1, ?, NULL)", (latest.isoformat(),))
        return []
    last = datetime.fromisoformat(row[0])
    if latest <= last:
        return []
    active = decode_trade(row[1]) if row[1] else None
    if active and last < bars[0].time - MINUTE:
        raise ValueError("Position history missing; manual reconciliation required")
    messages = []
    for bar in bars:
        if bar.time <= last:
            continue
        if active is not None:
            outcome = advance_trade(active, bar, point, SLIPPAGE)
            if outcome:
                if active.get("notified", False):
                    messages.append(format_result(active, outcome, bar.time + MINUTE))
                active = None
    if active is None:
        setups = price_action_setups(bars, MINUTE)
        setups = filter_m1_by_m5_ema(setups, aggregate_m5(bars))
        setup = setups.get(current)
        if setup:
            spread_points = round((ask - bid) / point)
            quote_bar = Bar(current, bid, bid, bid, bid, spread_points)
            active = open_trade(setup, quote_bar, point, SLIPPAGE)
            if active:
                active["notified"] = False
                messages.append(format_signal(active))
    with db:
        db.execute("UPDATE state SET last_closed = ?, active = ? WHERE id = 1",
                   (latest.isoformat(), encode_trade(active) if active else None))
        for text in messages:
            db.execute("INSERT INTO events (message, status, created) VALUES (?, 'pending', ?)", (text, time.time()))
    return messages


async def run():
    from telethon import TelegramClient

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed-dir", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".local/share/spyder-gold-demo")
    parser.add_argument("--telegram-config", type=Path, required=True)
    parser.add_argument("--telegram-session", type=Path, required=True)
    args = parser.parse_args()
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_fd = os.open(args.state_dir / "service.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("Gold demo service is already running.")
    db_path = args.state_dir / "state.sqlite"
    fd = os.open(db_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    os.fchmod(fd, 0o600)
    os.close(fd)
    db = sqlite3.connect(db_path)
    db.execute("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, last_closed TEXT NOT NULL, active TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL)")
    db.commit()
    credentials = json.loads(args.telegram_config.read_text())
    if not args.telegram_session.is_file():
        raise SystemExit("Authorized Telegram session not found.")
    client = TelegramClient(str(args.telegram_session), credentials["api_id"], credentials["api_hash"],
                            request_retries=0, connection_retries=0, auto_reconnect=False, flood_sleep_threshold=0)
    await client.connect()
    if not await client.is_user_authorized():
        await client.disconnect()
        raise SystemExit("Telegram session is not authorized.")
    channel = await client.get_entity(CHAT)
    if not await send_telegram(client, channel, "🧪 DEMO TEST: Telegram connected; MT5 feed check pending. No trade has been placed."):
        await client.disconnect()
        raise SystemExit("Telegram test delivery failed or is unconfirmed. Service not started.")
    with db:
        abandoned = db.execute("UPDATE events SET status = 'unconfirmed' WHERE status IN ('pending', 'attempted')").rowcount
    if abandoned:
        print("Previous delivery was unconfirmed; check Telegram and the local event log.", flush=True)
    print("Demo-only service started; waiting for fresh MT5 snapshots. No trading orders are placed.", flush=True)
    warned = False
    last_success = time.monotonic()
    feed_verified = False
    while True:
        if not client.is_connected():
            raise SystemExit("Telegram disconnected; demo service stopped.")
        try:
            bars, current, bid, ask, point = read_snapshot(args.feed_dir, time.time())
            process_snapshot(db, bars, current, bid, ask, point)
            if not feed_verified:
                print("Fresh MT5 feed verified.", flush=True)
                feed_verified = True
            last_success = time.monotonic()
            warned = False
        except ValueError as error:
            if "manual reconciliation required" in str(error):
                raise SystemExit("Position history missing; service stopped for manual reconciliation.")
            if not warned and time.monotonic() - last_success > 90:
                print("Feed unavailable, invalid or stale; no new signals. Check MT5 and local state.", flush=True)
                warned = True
        except (OSError, sqlite3.Error):
            if not warned and time.monotonic() - last_success > 90:
                print("Feed unavailable, invalid or stale; no new signals. Check MT5 and local state.", flush=True)
                warned = True
        events = db.execute("SELECT id, message, created FROM events WHERE status = 'pending' ORDER BY id").fetchall()
        for event_id, text, created in events:
            with db:
                db.execute("UPDATE events SET status = 'attempted' WHERE id = ? AND status = 'pending'", (event_id,))
            quote_path = args.feed_dir / "spyder_gold_quote.tsv"
            try:
                fresh = 0 <= time.time() - quote_path.stat().st_mtime <= 15 and 0 <= time.time() - created <= 15
            except OSError:
                fresh = False
            sent = fresh and await send_telegram(client, channel, text)
            with db:
                db.execute("UPDATE events SET status = ? WHERE id = ?", ("sent" if sent else "unconfirmed", event_id))
                if sent and text.startswith("🧪 DEMO ONLY"):
                    raw = db.execute("SELECT active FROM state WHERE id = 1").fetchone()[0]
                    if raw:
                        active = decode_trade(raw)
                        if f"Signal bar (broker time): {active['opened']:%Y-%m-%d %H:%M}" in text:
                            active["notified"] = True
                            db.execute("UPDATE state SET active = ? WHERE id = 1", (encode_trade(active),))
            print("Demo message sent." if sent else "Telegram delivery unconfirmed; not retried automatically.", flush=True)
        await asyncio.sleep(2)


if __name__ == "__main__":
    asyncio.run(run())

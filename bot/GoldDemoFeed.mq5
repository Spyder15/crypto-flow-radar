// Read-only MT5 price feed for the experimental gold demo signal service.
#property strict
#property version "1.00"

input string InpSymbol = "XAUUSD";
input int InpHistoryBars = 10000;

datetime lastExportedBar = 0;

int OnInit()
{
   if(_Symbol != InpSymbol || InpHistoryBars < 1500)
   {
      Print("Attach to the configured gold symbol and request at least 1500 M1 bars.");
      return INIT_PARAMETERS_INCORRECT;
   }
   return INIT_SUCCEEDED;
}

void OnTick()
{
   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
      return;
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick) || tick.bid <= 0 || tick.ask < tick.bid)
      return;
   datetime current = iTime(_Symbol, PERIOD_M1, 0);
   if(current <= 0 || current == lastExportedBar || tick.time < current || tick.time - current > 15)
      return;
   MqlRates rates[];
   ArraySetAsSeries(rates, false);
   int count = CopyRates(_Symbol, PERIOD_M1, 1, InpHistoryBars, rates);
   if(count < 1500 || rates[count-1].time + 60 != current)
      return;
   int file = FileOpen("spyder_gold_bars.tmp", FILE_WRITE | FILE_CSV | FILE_ANSI | FILE_COMMON, '\t');
   if(file == INVALID_HANDLE)
      return;
   FileWrite(file, "<DATE>", "<TIME>", "<OPEN>", "<HIGH>", "<LOW>", "<CLOSE>", "<SPREAD>");
   for(int i = 0; i < count; i++)
   {
      string stamp = TimeToString(rates[i].time, TIME_DATE | TIME_MINUTES);
      FileWrite(file, StringSubstr(stamp, 0, 10), StringSubstr(stamp, 11) + ":00",
                DoubleToString(rates[i].open, _Digits), DoubleToString(rates[i].high, _Digits),
                DoubleToString(rates[i].low, _Digits), DoubleToString(rates[i].close, _Digits),
                rates[i].spread);
   }
   FileClose(file);
   if(!FileMove("spyder_gold_bars.tmp", FILE_COMMON, "spyder_gold_bars.tsv", FILE_COMMON | FILE_REWRITE))
      return;
   file = FileOpen("spyder_gold_quote.tmp", FILE_WRITE | FILE_CSV | FILE_ANSI | FILE_COMMON, '\t');
   if(file == INVALID_HANDLE)
      return;
   FileWrite(file, _Symbol, TimeToString(current, TIME_DATE | TIME_MINUTES) + ":00",
             TimeToString(tick.time, TIME_DATE | TIME_SECONDS), DoubleToString(tick.bid, _Digits),
             DoubleToString(tick.ask, _Digits), DoubleToString(_Point, _Digits));
   FileClose(file);
   if(FileMove("spyder_gold_quote.tmp", FILE_COMMON, "spyder_gold_quote.tsv", FILE_COMMON | FILE_REWRITE))
      lastExportedBar = current;
}

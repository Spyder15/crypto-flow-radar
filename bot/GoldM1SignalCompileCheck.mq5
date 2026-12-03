// Compile-only smoke check; no trade requests are sent.
#property script_show_inputs
#include "GoldM1Signal.mqh"
#include "GoldDemoRisk.mqh"

void OnStart()
{
   GoldM1Signal engine;
   MqlRates bar = {};
   GoldSignal signal;
   engine.Advance(bar, signal);
   GoldDemoRiskState risk = {0, 0, 1000, false};
   Print(GoldRiskEntryAllowed(risk, 1000, 7));
}

// Experimental XAUUSD demo-only EA. Never attach it to a real-money account.
#property strict
#property version "1.00"

#include <Trade/Trade.mqh>
#include "GoldM1Signal.mqh"
#include "GoldDemoRisk.mqh"

input ulong InpMagic = 9631427;
input int InpDeviationPoints = 100;
input bool InpAllowDemoOrders = false;

CTrade trade;
GoldM1Signal engine;
GoldDemoRiskState risk;
int atrHandle = INVALID_HANDLE;
datetime lastBar = 0;
datetime stateDay = 0;
datetime pauseUntil = 0;
datetime basketStart = 0;
ulong primaryId = 0;
ulong hedgeId = 0;
double initialRisk = 0;
double primaryPriceRisk = 0, hedgePriceRisk = 0;
double primaryVolume = 0, hedgeVolume = 0;
int primaryPartial = 0, hedgePartial = 0;
bool basketActive = false;
bool hedged = false;
bool broken = false;
bool lockHeld = false;
bool historyReady = false;
datetime lastWarmupAttempt = 0;
string prefix;
long boundLogin = 0;
ulong diagnosticEvents = 0;
ulong diagnosticDayRollovers = 0;
ulong diagnosticSignals = 0;
ulong diagnosticPriceRiskRejected = 0;
ulong diagnosticOrderRejected = 0;
ulong diagnosticOrdersFilled = 0;

bool DemoAccount()
{
   return boundLogin > 0 && AccountInfoInteger(ACCOUNT_LOGIN) == boundLogin &&
          AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO &&
          AccountInfoInteger(ACCOUNT_MARGIN_MODE) == ACCOUNT_MARGIN_MODE_RETAIL_HEDGING;
}

string Key(const string name) { return prefix + name; }

bool Put(const string name, const double value)
{
   if(!MathIsValidNumber(value) || GlobalVariableSet(Key(name), value) == 0)
      return false;
   GlobalVariablesFlush();
   return true;
}

bool Read(const string name, double &value)
{
   return GlobalVariableCheck(Key(name)) && GlobalVariableGet(Key(name), value) &&
          MathIsValidNumber(value);
}

bool StoreState()
{
   return Put("step", risk.lotStep) && Put("losses", risk.dailyLosingBaskets) &&
          Put("day", (double)stateDay) && Put("baseline", risk.dayStartEquity) &&
          Put("pause", (double)pauseUntil) && Put("active", basketActive ? 1 : 0) &&
          Put("primary", (double)primaryId) && Put("hedge", (double)hedgeId) &&
          Put("start", (double)basketStart) && Put("initial", initialRisk) &&
          Put("hedged", hedged ? 1 : 0) &&
          Put("prisk", primaryPriceRisk) && Put("hrisk", hedgePriceRisk) &&
          Put("pvol", primaryVolume) && Put("hvol", hedgeVolume) &&
          Put("ppart", primaryPartial) && Put("hpart", hedgePartial);
}

bool BeginChange()
{
   return Put("pending", 1);
}

bool EndChange()
{
   return StoreState() && Put("pending", 0);
}

void LockOut(const string reason)
{
   broken = true;
   Put("broken", 1);
   Print("DEMO EA LOCKED: ", reason);
   Comment("DEMO EA LOCKED: ", reason);
}

bool LoadState()
{
   double version, pending, failure, step, losses, day, baseline, pause, active;
   double primary, hedge, start, initial, wasHedged, prisk, hrisk, pvol, hvol, ppart, hpart;
   if(!Read("version", version) || version != 1 ||
      !Read("pending", pending) || pending != 0 ||
      !Read("broken", failure) || failure != 0 ||
      !Read("step", step) || !Read("losses", losses) || !Read("day", day) ||
      !Read("baseline", baseline) || !Read("pause", pause) ||
      !Read("active", active) || !Read("primary", primary) ||
      !Read("hedge", hedge) || !Read("start", start) ||
      !Read("initial", initial) || !Read("hedged", wasHedged) ||
      !Read("prisk", prisk) || !Read("hrisk", hrisk) ||
      !Read("pvol", pvol) || !Read("hvol", hvol) ||
      !Read("ppart", ppart) || !Read("hpart", hpart))
      return false;
   if(step != MathFloor(step) || losses != MathFloor(losses) ||
      (active != 0 && active != 1) || (wasHedged != 0 && wasHedged != 1) ||
      day < 0 || baseline < 0 || pause < 0 || primary < 0 || hedge < 0 ||
      primary > 9007199254740991.0 || hedge > 9007199254740991.0 ||
      ppart != MathFloor(ppart) || ppart < 0 || ppart > 2 ||
      hpart != MathFloor(hpart) || hpart < 0 || hpart > 2)
      return false;
   risk.lotStep = (int)step;
   risk.dailyLosingBaskets = (int)losses;
   risk.dayStartEquity = baseline;
   risk.basketLossPause = false;
   stateDay = (datetime)day;
   pauseUntil = (datetime)pause;
   basketActive = active == 1;
   primaryId = (ulong)primary;
   hedgeId = (ulong)hedge;
   basketStart = (datetime)start;
   initialRisk = initial;
   hedged = wasHedged == 1;
   primaryPriceRisk = prisk;
   hedgePriceRisk = hrisk;
   primaryVolume = pvol;
   hedgeVolume = hvol;
   primaryPartial = (int)ppart;
   hedgePartial = (int)hpart;
   return risk.lotStep >= 0 && risk.lotStep <= 2 &&
          risk.dailyLosingBaskets >= 0 && risk.dailyLosingBaskets <= 10 &&
          (!basketActive || (primaryId > 0 && basketStart > 0 && initialRisk > 0 &&
                             primaryPriceRisk > 0 && primaryVolume > 0 &&
                             (!hedged || (hedgeId > 0 && hedgePriceRisk > 0 &&
                                          hedgeVolume > 0))));
}

bool MyPosition(const ulong ticket)
{
   return ticket != 0 && PositionSelectByTicket(ticket) &&
          PositionGetString(POSITION_SYMBOL) == _Symbol &&
          PositionGetInteger(POSITION_MAGIC) == (long)InpMagic;
}

int PositionCount()
{
   int count = 0;
   for(int i = 0; i < PositionsTotal(); i++)
      if(MyPosition(PositionGetTicket(i)))
         count++;
   return count;
}

bool NoPendingOrders()
{
   for(int i = 0; i < OrdersTotal(); i++)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket != 0 && OrderGetString(ORDER_SYMBOL) == _Symbol &&
         OrderGetInteger(ORDER_MAGIC) == (long)InpMagic)
         return false;
   }
   return true;
}

bool CloseBasket()
{
   if(!DemoAccount())
      return false;
   bool ok = true;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0 || OrderGetString(ORDER_SYMBOL) != _Symbol ||
         OrderGetInteger(ORDER_MAGIC) != (long)InpMagic)
         continue;
      if(!DemoAccount() || !trade.OrderDelete(ticket) ||
         trade.ResultRetcode() != TRADE_RETCODE_DONE)
         ok = false;
   }
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(!MyPosition(ticket))
         continue;
      if(!DemoAccount() || !trade.PositionClose(ticket) ||
         trade.ResultRetcode() != TRADE_RETCODE_DONE)
         ok = false;
   }
   return ok && PositionCount() == 0 && NoPendingOrders();
}

bool HistoryForPosition(const ulong id, double &net)
{
   if(id == 0 || !HistorySelectByPosition(id))
      return false;
   bool found = false;
   net = 0;
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong deal = HistoryDealGetTicket(i);
      if(deal == 0 || (ulong)HistoryDealGetInteger(deal, DEAL_POSITION_ID) != id)
         continue;
      if(HistoryDealGetString(deal, DEAL_SYMBOL) != _Symbol)
         return false;
      found = true;
      net += HistoryDealGetDouble(deal, DEAL_PROFIT) +
             HistoryDealGetDouble(deal, DEAL_COMMISSION) +
             HistoryDealGetDouble(deal, DEAL_SWAP) +
             HistoryDealGetDouble(deal, DEAL_FEE);
   }
   return found && MathIsValidNumber(net);
}

bool BasketNet(double &net)
{
   double value = 0;
   if(!HistoryForPosition(primaryId, value))
      return false;
   net = value;
   if(hedgeId != 0)
   {
      if(!HistoryForPosition(hedgeId, value))
         return false;
      net += value;
   }
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(!MyPosition(ticket))
         continue;
      ulong id = (ulong)PositionGetInteger(POSITION_IDENTIFIER);
      if(id != primaryId && id != hedgeId)
         return false;
      if(PositionGetDouble(POSITION_SL) <= 0)
         return false;
      net += PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
   }
   return MathIsValidNumber(net);
}

bool MyHistoryExists()
{
   if(!HistorySelect(0, TimeCurrent() + 60))
      return true;
   for(int i = 0; i < HistoryDealsTotal(); i++)
   {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket != 0 && HistoryDealGetString(ticket, DEAL_SYMBOL) == _Symbol &&
         HistoryDealGetInteger(ticket, DEAL_MAGIC) == (long)InpMagic)
         return true;
   }
   return false;
}

datetime BrokerDay(const datetime now)
{
   MqlDateTime dt;
   if(!TimeToStruct(now, dt))
      return 0;
   dt.hour = dt.min = dt.sec = 0;
   return StructToTime(dt);
}

bool UpdateDay(const datetime now)
{
   datetime day = BrokerDay(now);
   if(day <= 0)
      return false;
   if(day == stateDay)
      return true;
   if(!BeginChange())
      return false;
   stateDay = day;
   risk.dailyLosingBaskets = 0;
   risk.dayStartEquity = 0;
   if(MQLInfoInteger(MQL_TESTER))
      diagnosticDayRollovers++;
   return EndChange();
}

bool Warmup()
{
   MqlRates bars[];
   ArraySetAsSeries(bars, false);
   int count = CopyRates(_Symbol, PERIOD_M1, 1, 15000, bars);
   if(count < 1500)
      return false;
   bool gap = false;
   engine.Reset();
   GoldSignal signal;
   for(int i = 0; i < count; i++)
   {
      if(i > 0 && bars[i].time != bars[i - 1].time + 60)
         gap = true;
      engine.Advance(bars[i], signal);
   }
   lastBar = bars[count - 1].time;
   return gap;
}

bool VolumeValid(const double volume)
{
   double minimum = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maximum = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   if(minimum <= 0 || maximum < minimum || step <= 0 ||
      volume < minimum - 1e-8 || volume > maximum + 1e-8)
      return false;
   return MathAbs(volume / step - MathRound(volume / step)) < 1e-7;
}

double NormalizeStop(const double price, const bool buy)
{
   double size = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(size <= 0)
      return 0;
   double result = buy ? MathFloor(price / size) * size : MathCeil(price / size) * size;
   return NormalizeDouble(result, (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS));
}

bool PositionRisk(const bool buy, const double volume, const double entry,
                  const double stop, double &amount)
{
   double result = 0;
   ENUM_ORDER_TYPE type = buy ? ORDER_TYPE_BUY : ORDER_TYPE_SELL;
   if(stop <= 0 || volume <= 0 ||
      !OrderCalcProfit(type, _Symbol, volume, entry, stop, result) || result >= 0)
      return false;
   amount = -result;
   return MathIsValidNumber(amount);
}

bool CurrentOpenRisk(double &amount)
{
   amount = 0;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(!MyPosition(ticket))
         continue;
      double r = 0;
      bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
      double stop = PositionGetDouble(POSITION_SL);
      if(stop <= 0 ||
         !OrderCalcProfit(buy ? ORDER_TYPE_BUY : ORDER_TYPE_SELL, _Symbol,
                          PositionGetDouble(POSITION_VOLUME),
                          PositionGetDouble(POSITION_PRICE_OPEN), stop, r) ||
         !MathIsValidNumber(r))
         return false;
      amount += MathMax(0, -r);
   }
   return true;
}

bool GetPositionById(const ulong id, ulong &ticket)
{
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ticket = PositionGetTicket(i);
      if(MyPosition(ticket) && (ulong)PositionGetInteger(POSITION_IDENTIFIER) == id)
         return true;
   }
   ticket = 0;
   return false;
}

bool OpenLeg(const bool buy, const double volume, const double stop,
             const double budget, const bool isHedge)
{
   if(!DemoAccount() || broken || !NoPendingOrders() || !VolumeValid(volume))
      return false;
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick) || tick.bid <= 0 || tick.ask < tick.bid ||
      TimeCurrent() - tick.time > 15 || TimeCurrent() < tick.time)
      return false;
   double price = buy ? tick.ask : tick.bid;
   double amount = 0, margin = 0;
   double minDistance = MathMax(SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL),
                                SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL)) * _Point;
   if((buy && stop >= tick.bid - minDistance) ||
      (!buy && stop <= tick.ask + minDistance) ||
      !PositionRisk(buy, volume, price, stop, amount) || amount > budget ||
      !OrderCalcMargin(buy ? ORDER_TYPE_BUY : ORDER_TYPE_SELL,
                       _Symbol, volume, price, margin) ||
      margin > AccountInfoDouble(ACCOUNT_MARGIN_FREE))
      return false;
   if(!BeginChange())
   {
      LockOut("cannot persist order intent");
      return false;
   }
   if(!DemoAccount())
   {
      LockOut("account changed before order");
      return false;
   }
   bool sent = buy ? trade.Buy(volume, _Symbol, 0, stop, 0, "Gold demo")
                   : trade.Sell(volume, _Symbol, 0, stop, 0, "Gold demo");
   if(!sent || trade.ResultRetcode() != TRADE_RETCODE_DONE)
   {
      LockOut("order result uncertain or rejected; reconciliation required");
      CloseBasket();
      return false;
   }
   ulong deal = trade.ResultDeal();
   if(deal == 0 || !HistoryDealSelect(deal))
   {
      LockOut("filled order history unavailable");
      CloseBasket();
      return false;
   }
   ulong id = (ulong)HistoryDealGetInteger(deal, DEAL_POSITION_ID);
   ulong ticket = 0;
   if(id == 0 || id > 9007199254740991 || !GetPositionById(id, ticket) ||
      MathAbs(PositionGetDouble(POSITION_VOLUME) - volume) > 1e-8)
   {
      LockOut("filled position could not be verified");
      CloseBasket();
      return false;
   }
   double actualRisk = 0;
   if(!PositionRisk(buy, PositionGetDouble(POSITION_VOLUME),
                    PositionGetDouble(POSITION_PRICE_OPEN),
                    PositionGetDouble(POSITION_SL), actualRisk) ||
      actualRisk > budget)
   {
      LockOut("filled position risk exceeded budget or cannot be verified");
      CloseBasket();
      return false;
   }
   if(isHedge)
   {
      hedgeId = id;
      hedged = true;
      hedgePriceRisk = MathAbs(PositionGetDouble(POSITION_PRICE_OPEN) -
                               PositionGetDouble(POSITION_SL));
      hedgeVolume = volume;
      hedgePartial = 0;
   }
   else
   {
      primaryId = id;
      hedgeId = 0;
      hedged = false;
      basketStart = TimeCurrent();
      initialRisk = actualRisk;
      primaryPriceRisk = MathAbs(PositionGetDouble(POSITION_PRICE_OPEN) -
                                 PositionGetDouble(POSITION_SL));
      primaryVolume = volume;
      primaryPartial = 0;
      hedgePriceRisk = hedgeVolume = 0;
      hedgePartial = 0;
      basketActive = true;
   }
   if(!EndChange())
   {
      LockOut("filled position state could not be persisted");
      CloseBasket();
      return false;
   }
   if(MQLInfoInteger(MQL_TESTER))
      diagnosticOrdersFilled++;
   return true;
}

bool FinishBasket(const double net)
{
   if(!BeginChange() || !GoldRiskCompleteBasket(risk, net))
      return false;
   basketActive = false;
   primaryId = hedgeId = 0;
   basketStart = 0;
   initialRisk = 0;
   primaryPriceRisk = hedgePriceRisk = primaryVolume = hedgeVolume = 0;
   primaryPartial = hedgePartial = 0;
   hedged = false;
   return EndChange();
}

void EmergencyClose(const string reason)
{
   LockOut(reason);
   CloseBasket();
}

bool ManagePosition(const ulong id, const bool isHedge, const MqlTick &tick,
                    const double atr)
{
   ulong ticket = 0;
   if(id == 0 || !GetPositionById(id, ticket))
      return false;
   double priceRisk = isHedge ? hedgePriceRisk : primaryPriceRisk;
   double initialVolume = isHedge ? hedgeVolume : primaryVolume;
   int partial = isHedge ? hedgePartial : primaryPartial;
   double volume = PositionGetDouble(POSITION_VOLUME);
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double minimum = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double tickSize = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(priceRisk <= 0 || initialVolume <= 0 || volume <= 0 ||
      step <= 0 || minimum <= 0 || tickSize <= 0)
   {
      EmergencyClose("partial/trailing state unavailable");
      return true;
   }
   bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
   double entry = PositionGetDouble(POSITION_PRICE_OPEN);
   double stop = PositionGetDouble(POSITION_SL);
   double current = buy ? tick.bid : tick.ask;
   double favorable = buy ? current - entry : entry - current;
   if(partial == 0 && volume < initialVolume - step * 0.5)
   {
      if(!BeginChange())
      {
         EmergencyClose("cannot persist partial-close recovery");
         return true;
      }
      if(isHedge) hedgePartial = 1; else primaryPartial = 1;
      if(!EndChange())
         EmergencyClose("partial-close recovery state failed");
      return true;
   }
   if(partial == 0 && favorable >= priceRisk)
   {
      double closeVolume = MathFloor(volume * 0.5 / step + 1e-8) * step;
      double maxClose = MathFloor((volume - minimum) / step + 1e-8) * step;
      closeVolume = NormalizeDouble(MathMin(closeVolume, maxClose), 8);
      if(!BeginChange())
      {
         EmergencyClose("cannot persist partial-close intent");
         return true;
      }
      int completed = 2;
      if(closeVolume >= minimum - 1e-8)
      {
         if(!DemoAccount() || !trade.PositionClosePartial(ticket, closeVolume) ||
            trade.ResultRetcode() != TRADE_RETCODE_DONE ||
            !GetPositionById(id, ticket) ||
            MathAbs(PositionGetDouble(POSITION_VOLUME) - (volume - closeVolume)) > 1e-8)
         {
            EmergencyClose("partial close failed or is uncertain");
            return true;
         }
         completed = 1;
      }
      if(isHedge) hedgePartial = completed; else primaryPartial = completed;
      if(!EndChange())
         EmergencyClose("partial-close state failed");
      return true;
   }
   if(favorable < priceRisk)
      return false;
   double newStop = NormalizeStop(buy ? tick.bid - atr : tick.ask + atr, buy);
   double distance = MathMax(SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL),
                             SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL)) * _Point;
   bool tightens = buy ? newStop > stop + tickSize * 0.5
                       : newStop < stop - tickSize * 0.5;
   bool allowed = buy ? tick.bid - newStop >= distance : newStop - tick.ask >= distance;
   if(!tightens || !allowed)
      return false;
   if(!BeginChange())
   {
      EmergencyClose("cannot persist trailing-stop intent");
      return true;
   }
   double tp = PositionGetDouble(POSITION_TP);
   if(!DemoAccount() || !trade.PositionModify(ticket, newStop, tp) ||
      trade.ResultRetcode() != TRADE_RETCODE_DONE ||
      !GetPositionById(id, ticket) ||
      MathAbs(PositionGetDouble(POSITION_SL) - newStop) > tickSize * 0.5)
   {
      EmergencyClose("trailing stop failed or is uncertain");
      return true;
   }
   if(!EndChange())
      EmergencyClose("trailing-stop state failed");
   return true;
}

void RunEngine()
{
   if(MQLInfoInteger(MQL_TESTER))
      diagnosticEvents++;
   if(!DemoAccount())
   {
      Comment("DEMO EA: demo hedging account required; no trade requests");
      return;
   }
   if(broken)
   {
      CloseBasket();
      return;
   }
   datetime now = TimeCurrent();
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);
   bool dailyValid = UpdateDay(now);
   int count = PositionCount();
   if(!NoPendingOrders() || count > 2 || (!basketActive && count > 0))
   {
      EmergencyClose("unexpected open order or position");
      return;
   }
   if(!dailyValid)
   {
      if(basketActive || count > 0)
         EmergencyClose("broker day or daily state unavailable");
      else
         Comment("DEMO EA: broker day or daily state unavailable");
      return;
   }
   if(basketActive && count == 0)
   {
      double closedNet = 0;
      if(!BasketNet(closedNet) || !FinishBasket(closedNet))
         LockOut("completed basket could not be reconciled");
      return;
   }
   if(!GoldRiskStateValid(risk) || !MathIsValidNumber(equity) || equity <= 0)
   {
      if(!BeginChange())
      {
         EmergencyClose("cannot persist invalid-equity pause");
         return;
      }
      pauseUntil = BrokerDay(now) + 86400 + 7 * 3600;
      if(!EndChange() || !CloseBasket())
         EmergencyClose("invalid-equity close or state failed");
      return;
   }
   if(basketActive)
   {
      double net = 0;
      if(!BasketNet(net))
      {
         EmergencyClose("basket history or stop unavailable");
         return;
      }
      if(GoldRiskBasketLimit(net, equity))
      {
         if(!BeginChange())
         {
            EmergencyClose("cannot persist basket loss pause");
            return;
         }
         pauseUntil = BrokerDay(now) + 86400 + 7 * 3600;
         if(!EndChange() || !CloseBasket())
            EmergencyClose("basket loss close or state failed");
         return;
      }
      double openRisk = 0;
      if(!CurrentOpenRisk(openRisk) || openRisk > equity * 0.005)
      {
         EmergencyClose("open stop risk exceeded the basket limit");
         return;
      }
      double target = hedged ? 0.1 : 1.5;
      if(net >= initialRisk * target || now - basketStart >= 12 * 3600)
      {
         if(!CloseBasket())
            EmergencyClose("basket target/timeout close failed");
         return;
      }
      MqlTick manageTick;
      double manageAtr[1];
      if(atrHandle == INVALID_HANDLE || CopyBuffer(atrHandle, 0, 1, 1, manageAtr) != 1 ||
         manageAtr[0] <= 0 || !SymbolInfoTick(_Symbol, manageTick) ||
         manageTick.bid <= 0 || manageTick.ask < manageTick.bid ||
         now < manageTick.time || now - manageTick.time > 15)
      {
         EmergencyClose("management price or ATR unavailable");
         return;
      }
      if(ManagePosition(primaryId, false, manageTick, manageAtr[0]) ||
         ManagePosition(hedgeId, true, manageTick, manageAtr[0]))
         return;
   }
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick) || tick.bid <= 0 || tick.ask < tick.bid ||
      now < tick.time || now - tick.time > 15)
      return;
   double mid = (tick.ask + tick.bid) / 2.0;
   if(mid <= 0 || (tick.ask - tick.bid) / mid * 100.0 > 0.08)
      return;
   MqlDateTime dt;
   if(!TimeToStruct(now, dt))
      return;
   risk.basketLossPause = now < pauseUntil;
   if(!GoldRiskEntryAllowed(risk, equity, dt.hour))
      return;
   if(!InpAllowDemoOrders || atrHandle == INVALID_HANDLE)
      return;

   if(basketActive && count == 1 && !hedged)
   {
      ulong ticket;
      if(!GetPositionById(primaryId, ticket))
         return;
      double atr[1];
      if(CopyBuffer(atrHandle, 0, 1, 1, atr) != 1 || atr[0] <= 0)
         return;
      bool primaryBuy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
      double entry = PositionGetDouble(POSITION_PRICE_OPEN);
      if((primaryBuy && mid > entry - atr[0]) ||
         (!primaryBuy && mid < entry + atr[0]))
         return;
      bool buy = !primaryBuy;
      double minDistance = MathMax(SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL),
                                   SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL)) * _Point;
      double tickSize = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      if(tickSize <= 0)
         return;
      double distance = MathMax(2 * atr[0], minDistance + tickSize);
      double price = buy ? tick.ask : tick.bid;
      double stop = NormalizeStop(buy ? price - distance : price + distance, buy);
      double openRisk = 0, oneLotRisk = 0;
      if(!CurrentOpenRisk(openRisk) || !PositionRisk(buy, 1, price, stop, oneLotRisk))
         return;
      double budget = MathMin(equity * 0.0025,
                              MathMax(0, equity * 0.005 - openRisk)) * 0.8;
      double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
      if(step <= 0)
         return;
      double maxVolume = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
      double volume = MathFloor(MathMin(maxVolume, budget / oneLotRisk) / step) * step;
      OpenLeg(buy, volume, stop, budget, true);
      return;
   }
   if(basketActive)
      return;

   if(!historyReady)
   {
      if(lastWarmupAttempt == 0 || now - lastWarmupAttempt >= 60)
      {
         lastWarmupAttempt = now;
         historyReady = Warmup();
      }
      return;
   }
   MqlRates bars[];
   ArraySetAsSeries(bars, false);
   if(CopyRates(_Symbol, PERIOD_M1, 1, 1, bars) != 1 || bars[0].time == lastBar)
      return;
   if(bars[0].time != lastBar + 60)
   {
      historyReady = Warmup();
      return;
   }
   lastBar = bars[0].time;
   GoldSignal signal;
   if(!engine.Advance(bars[0], signal))
      return;
   if(MQLInfoInteger(MQL_TESTER))
      diagnosticSignals++;
   if(now < signal.entryTime || now - signal.entryTime > 15)
      return;
   bool buy = signal.direction == 1;
   double price = buy ? tick.ask : tick.bid;
   double stop = NormalizeStop(signal.stop, buy);
   double distance = buy ? price - stop : stop - price;
   if(signal.atr <= 0 || distance <= 2 * (tick.ask - tick.bid) ||
      distance > 3 * signal.atr)
   {
      if(MQLInfoInteger(MQL_TESTER))
      {
         diagnosticPriceRiskRejected++;
         PrintFormat("DEMO TEST PRICE REJECTION: direction=%s price=%.8f stop=%.8f "
                     "distance=%.8f spread=%.8f atr=%.8f invalid_atr=%d "
                     "too_close=%d too_far=%d", buy ? "buy" : "sell", price, stop,
                     distance, tick.ask - tick.bid, signal.atr, signal.atr <= 0,
                     distance <= 2 * (tick.ask - tick.bid), distance > 3 * signal.atr);
      }
      return;
   }
   double budget = equity * 0.005 * 0.8;
   if(!OpenLeg(buy, GoldRiskLot(risk), stop, budget, false) &&
      MQLInfoInteger(MQL_TESTER))
      diagnosticOrderRejected++;
}

int OnInit()
{
   boundLogin = AccountInfoInteger(ACCOUNT_LOGIN);
   if(!DemoAccount() || _Symbol != "XAUUSD" || _Period != PERIOD_M1 ||
      InpMagic == 0 || InpDeviationPoints < 0)
   {
      Print("Requires DEMO hedging account and XAUUSD M1; initialization rejected.");
      return INIT_FAILED;
   }
   Print("WARNING: 3% daily equity drawdown limit is disabled.");
   prefix = StringFormat("GDE_%I64d_%I64u_%s_", AccountInfoInteger(ACCOUNT_LOGIN),
                         InpMagic, _Symbol);
   if(StringLen(prefix) + 8 > 63)
      return INIT_FAILED;
   if(!GlobalVariableTemp(Key("lock")) ||
      !GlobalVariableSetOnCondition(Key("lock"), (double)ChartID(), 0))
   {
      Print("Another instance is active or lock unavailable.");
      return INIT_FAILED;
   }
   lockHeld = true;
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpDeviationPoints);
   if(!trade.SetTypeFillingBySymbol(_Symbol))
   {
      LockOut("broker filling mode unavailable");
      CloseBasket();
   }
   if(!broken && GlobalVariableCheck(Key("version")))
   {
      if(!LoadState())
      {
         LockOut("saved state incomplete or previous operation interrupted");
         CloseBasket();
      }
   }
   else if(!broken)
   {
      if(PositionCount() != 0 || !NoPendingOrders() || MyHistoryExists())
      {
         LockOut("existing position or history without saved state");
         CloseBasket();
      }
      else
      {
         risk.lotStep = risk.dailyLosingBaskets = 0;
         risk.dayStartEquity = 0;
         risk.basketLossPause = false;
         if(!Put("pending", 1) || !Put("broken", 0) || !StoreState() ||
            !Put("pending", 0) || !Put("version", 1))
         {
            LockOut("could not initialize persistent state");
            CloseBasket();
         }
      }
   }
   atrHandle = iATR(_Symbol, PERIOD_M5, 14);
   historyReady = Warmup();
   if(!EventSetTimer(1))
   {
      LockOut("timer unavailable");
      CloseBasket();
      return INIT_FAILED;
   }
   if(atrHandle == INVALID_HANDLE || !historyReady)
      Print("Indicator/history unavailable; new entries will remain blocked.");
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   if(MQLInfoInteger(MQL_TESTER))
      PrintFormat("DEMO TEST DIAGNOSTICS: events=%I64u day_rollovers=%I64u signals=%I64u "
                  "price_risk_rejected=%I64u order_rejected=%I64u "
                  "legs_filled=%I64u", diagnosticEvents, diagnosticDayRollovers, diagnosticSignals,
                  diagnosticPriceRiskRejected, diagnosticOrderRejected,
                  diagnosticOrdersFilled);
   EventKillTimer();
   if(atrHandle != INVALID_HANDLE)
      IndicatorRelease(atrHandle);
   if(lockHeld)
      GlobalVariableSetOnCondition(Key("lock"), 0, (double)ChartID());
   Comment("");
}

void OnTick() { RunEngine(); }
void OnTimer() { RunEngine(); }

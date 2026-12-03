// Basket policy only; the caller must persist state and account for all fills.
struct GoldDemoRiskState
{
   int lotStep;
   int dailyLosingBaskets;
   double dayStartEquity; // Retained for compatibility with saved EA state.
   bool basketLossPause;
};

bool GoldRiskStateValid(const GoldDemoRiskState &state)
{
   return state.lotStep >= 0 && state.lotStep <= 2 &&
          state.dailyLosingBaskets >= 0 && state.dailyLosingBaskets <= 10 &&
          MathIsValidNumber(state.dayStartEquity) && state.dayStartEquity >= 0;
}

bool GoldRiskCompleteBasket(GoldDemoRiskState &state, const double net)
{
   if(!GoldRiskStateValid(state) || !MathIsValidNumber(net))
      return false;
   if(net < 0)
   {
      if(state.dailyLosingBaskets < 10)
         state.dailyLosingBaskets++;
      if(state.lotStep < 2)
         state.lotStep++;
   }
   else if(net > 0)
      state.lotStep = 0;
   return true;
}

double GoldRiskLot(const GoldDemoRiskState &state)
{
   if(!GoldRiskStateValid(state))
      return 0;
   return 0.01 * (state.lotStep + 1);
}

bool GoldRiskBasketLimit(const double basketNet, const double equity)
{
   return !MathIsValidNumber(basketNet) || !MathIsValidNumber(equity) ||
          equity <= 0 || basketNet <= -equity * 0.005;
}

bool GoldRiskEntryAllowed(const GoldDemoRiskState &state, const double equity,
                          const int brokerHour)
{
   return brokerHour >= 7 && brokerHour < 22 &&
          !state.basketLossPause && state.dailyLosingBaskets < 10 &&
          GoldRiskStateValid(state) && MathIsValidNumber(equity) && equity > 0;
}

// Closed-bar signal engine only. It never submits or manages orders.
struct GoldSignal
{
   int direction;
   double stop;
   double atr;
   datetime entryTime;
};

class GoldM1Signal
{
private:
   MqlRates recent[11];
   int recentCount;
   bool hasPrevious;
   MqlRates previous;
   bool hasHigh, hasLow;
   double pivotHigh, pivotLow;
   int atrCount;
   double atrSum, atr;
   long index;
   int direction;
   long sweepIndex, zoneIndex;
   double extreme, zoneBottom, zoneTop;
   bool shifted, hasZone;
   int groupCount, emaCount;
   datetime groupStart, lastM5;
   double emaFast, emaSlow;

   void ClearSetup()
   {
      direction = 0;
      sweepIndex = 0;
      zoneIndex = 0;
      extreme = 0;
      shifted = false;
      hasZone = false;
      zoneBottom = zoneTop = 0;
   }

   void AdvanceM5(const MqlRates &bar)
   {
      datetime bucket = (datetime)((long)bar.time / 300 * 300);
      if(groupCount > 0 && groupStart != bucket)
         groupCount = 0;
      if(groupCount == 0)
         groupStart = bucket;
      if(bar.time != groupStart + groupCount * 60)
      {
         groupCount = 0;
         return;
      }
      groupCount++;
      if(groupCount != 5)
         return;
      if(emaCount == 0 || bucket != lastM5 + 300)
      {
         emaCount = 0;
         emaFast = emaSlow = bar.close;
      }
      else
      {
         emaFast += 2.0 / 10.0 * (bar.close - emaFast);
         emaSlow += 2.0 / 22.0 * (bar.close - emaSlow);
      }
      emaCount++;
      lastM5 = bucket;
      groupCount = 0;
   }

public:
   GoldM1Signal() { Reset(); }

   void Reset()
   {
      recentCount = 0;
      hasPrevious = false;
      hasHigh = hasLow = false;
      pivotHigh = pivotLow = 0;
      atrCount = 0;
      atrSum = atr = 0;
      index = 0;
      ClearSetup();
      groupCount = emaCount = 0;
      groupStart = lastM5 = 0;
      emaFast = emaSlow = 0;
   }

   bool Advance(const MqlRates &bar, GoldSignal &signal)
   {
      signal.direction = 0;
      signal.stop = signal.atr = 0;
      signal.entryTime = 0;
      if(hasPrevious && bar.time != previous.time + 60)
         Reset();
      AdvanceM5(bar);
      if(recentCount == 11)
      {
         for(int i = 1; i < 11; i++)
            recent[i - 1] = recent[i];
         recentCount--;
      }
      recent[recentCount++] = bar;
      if(recentCount == 11)
      {
         bool isHigh = true, isLow = true;
         for(int i = 0; i < 11; i++)
         {
            if(i == 5)
               continue;
            if(recent[5].high <= recent[i].high)
               isHigh = false;
            if(recent[5].low >= recent[i].low)
               isLow = false;
         }
         if(isHigh) { pivotHigh = recent[5].high; hasHigh = true; }
         if(isLow) { pivotLow = recent[5].low; hasLow = true; }
      }
      double tr = bar.high - bar.low;
      if(hasPrevious)
         tr = MathMax(tr, MathMax(MathAbs(bar.high - previous.close),
                                  MathAbs(bar.low - previous.close)));
      if(atrCount < 14)
      {
         atrSum += tr;
         atrCount++;
         if(atrCount == 14)
            atr = atrSum / 14.0;
      }
      else
         atr = (atr * 13.0 + tr) / 14.0;

      if(direction != 0 && index - sweepIndex > 15)
         ClearSetup();
      bool bull = hasLow && bar.low < pivotLow && bar.close > pivotLow;
      bool bear = hasHigh && bar.high > pivotHigh && bar.close < pivotHigh;
      if(bull || bear)
      {
         ClearSetup();
         if(bull != bear)
         {
            direction = bull ? 1 : -1;
            sweepIndex = index;
            extreme = bull ? bar.low : bar.high;
         }
      }
      if(direction != 0 && atr > 0 && index > sweepIndex && !shifted)
      {
         double body = MathAbs(bar.close - bar.open);
         if(direction == 1 && hasHigh && bar.close > pivotHigh &&
            bar.close > bar.open && body >= 0.8 * atr)
            shifted = true;
         if(direction == -1 && hasLow && bar.close < pivotLow &&
            bar.close < bar.open && body >= 0.8 * atr)
            shifted = true;
      }
      if(shifted && !hasZone && recentCount >= 3)
      {
         MqlRates twoAgo = recent[recentCount - 3];
         if(direction == 1 && bar.low > twoAgo.high)
         {
            zoneBottom = twoAgo.high;
            zoneTop = bar.low;
            hasZone = true;
         }
         if(direction == -1 && bar.high < twoAgo.low)
         {
            zoneBottom = bar.high;
            zoneTop = twoAgo.low;
            hasZone = true;
         }
         if(hasZone)
            zoneIndex = index;
      }
      bool found = false;
      if(hasZone && index > zoneIndex)
      {
         bool overlap = bar.low <= zoneTop && bar.high >= zoneBottom;
         bool rejection = direction == 1
                          ? bar.close > zoneBottom && bar.close > bar.open
                          : bar.close < zoneTop && bar.close < bar.open;
         if(overlap && rejection)
         {
            datetime entryTime = bar.time + 60;
            bool aligned = emaCount >= 21 && entryTime < lastM5 + 600 &&
                           (direction == 1 ? emaFast > emaSlow : emaFast < emaSlow);
            if(aligned)
            {
               signal.direction = direction;
               signal.stop = extreme + (direction == 1 ? -0.2 : 0.2) * atr;
               signal.atr = atr;
               signal.entryTime = entryTime;
               found = true;
            }
            ClearSetup();
         }
      }
      previous = bar;
      hasPrevious = true;
      index++;
      return found;
   }
};

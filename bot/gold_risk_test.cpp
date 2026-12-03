#include <cassert>
#include <cmath>
#include <limits>

bool MathIsValidNumber(double value) { return std::isfinite(value); }
#include "GoldDemoRisk.mqh"

bool near(double a, double b) { return std::fabs(a - b) < 1e-9; }

int main()
{
    GoldDemoRiskState state{0, 0, 1000, false};
    assert(near(GoldRiskLot(state), 0.01));
    assert(GoldRiskCompleteBasket(state, -1));
    assert(near(GoldRiskLot(state), 0.02));
    assert(GoldRiskCompleteBasket(state, 0));
    assert(near(GoldRiskLot(state), 0.02));
    assert(GoldRiskCompleteBasket(state, -1));
    assert(GoldRiskCompleteBasket(state, -1));
    assert(near(GoldRiskLot(state), 0.03));
    assert(GoldRiskCompleteBasket(state, 1));
    assert(near(GoldRiskLot(state), 0.01));
    assert(state.dailyLosingBaskets == 3);

    assert(!GoldRiskEntryAllowed(state, 1000, 6));
    assert(GoldRiskEntryAllowed(state, 1000, 7));
    assert(GoldRiskEntryAllowed(state, 1000, 21));
    assert(!GoldRiskEntryAllowed(state, 1000, 22));
    assert(GoldRiskEntryAllowed(state, 970, 7));
    state.dayStartEquity = 0;
    assert(GoldRiskEntryAllowed(state, 1000, 7));
    assert(!GoldRiskEntryAllowed(state, 0, 7));
    assert(GoldRiskBasketLimit(-5, 1000));
    assert(!GoldRiskBasketLimit(-4.99, 1000));
    state.basketLossPause = true;
    assert(!GoldRiskEntryAllowed(state, 1000, 7));
    state.basketLossPause = false;
    for (int i = 0; i < 7; ++i) assert(GoldRiskCompleteBasket(state, -1));
    assert(state.dailyLosingBaskets == 10);
    assert(!GoldRiskEntryAllowed(state, 1000, 7));
    assert(!GoldRiskCompleteBasket(state, std::numeric_limits<double>::quiet_NaN()));
    assert(!GoldRiskEntryAllowed(state, std::numeric_limits<double>::quiet_NaN(), 7));
    assert(GoldRiskBasketLimit(std::numeric_limits<double>::quiet_NaN(), 1000));
    state.dayStartEquity = -1;
    assert(near(GoldRiskLot(state), 0));
    assert(!GoldRiskEntryAllowed(state, 1000, 7));
}

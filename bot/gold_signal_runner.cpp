#include <algorithm>
#include <cmath>
#include <iomanip>
#include <iostream>

using datetime = long long;
struct MqlRates {
    datetime time;
    double open, high, low, close;
};
double MathMax(double a, double b) { return std::max(a, b); }
double MathAbs(double a) { return std::abs(a); }
#include "GoldM1Signal.mqh"

int main() {
    GoldM1Signal engine;
    MqlRates bar;
    while (std::cin >> bar.time >> bar.open >> bar.high >> bar.low >> bar.close) {
        GoldSignal signal;
        if (engine.Advance(bar, signal))
            std::cout << signal.entryTime << ' ' << signal.direction << ' '
                      << std::setprecision(17) << signal.stop << ' ' << signal.atr << '\n';
    }
    return std::cin.eof() ? 0 : 1;
}

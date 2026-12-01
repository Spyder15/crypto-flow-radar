export async function confirmDelivery(state, storage, sendTest) {
  if (state.deliveryCheck === "confirmed") return true;
  if (state.deliveryCheck === "attempted") return false;
  state.deliveryCheck = "attempted";
  await storage.put("monitor", state);
  if (!await sendTest()) return false;
  state.deliveryCheck = "confirmed";
  await storage.put("monitor", state);
  return true;
}

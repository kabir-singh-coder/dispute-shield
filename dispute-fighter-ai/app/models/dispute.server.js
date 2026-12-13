import db from "../db.server";

export function listDisputesForShop(shop) {
  return db.dispute.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
  });
}

export function findDisputeForShop(shop, disputeId) {
  return db.dispute.findFirst({
    where: { shop, disputeId },
  });
}

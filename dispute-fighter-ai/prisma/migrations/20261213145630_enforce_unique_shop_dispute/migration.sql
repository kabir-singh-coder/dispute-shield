-- Create a unique constraint so webhook retries upsert disputes per shop.
CREATE UNIQUE INDEX "Dispute_shop_disputeId_key" ON "Dispute"("shop", "disputeId");

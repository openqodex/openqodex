export interface OrderRecord {
  id: string;
  status: "pending" | "paid" | "shipped";
  totalCents: number;
  createdAt: string;
}

export interface OrderResponse {
  order_id: string;
  status: OrderRecord["status"];
  amount_cents: number;
  created_at: string;
}

export const ORDER_ROUTE = "/v1/orders/{id}";

export function handleGetOrder(order: OrderRecord): { statusCode: number; body: OrderResponse } {
  return {
    statusCode: 200,
    body: {
      order_id: order.id,
      status: order.status,
      amount_cents: order.totalCents,
      created_at: order.createdAt,
    },
  };
}

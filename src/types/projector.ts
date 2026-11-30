type Material<Id extends string> = { itemId: Id; amount: number };

export type OutputLane<Id extends string> = {
  feed: Material<Id>;
  product: Material<Id>;
  group: number;
};

export type Projector<Id extends string> = { fuel: Material<Id> } & (
  | { mode: "proportional"; feeds: Material<Id>[]; products: Material<Id>[] }
  | { mode: "independent"; lanes: OutputLane<Id>[] }
);

/** Materialize the ordinary recipe view from the same model used by the solver.
 * All fields are plain data so a planning problem can cross a Worker seam.
 */
export function projectorFlows<Id extends string>(projector: Projector<Id>) {
  const inputs = projector.mode === "proportional"
    ? projector.feeds : projector.lanes.map(lane => lane.feed);
  const outputs = projector.mode === "proportional"
    ? projector.products : projector.lanes.map(lane => lane.product);
  return { projector, inputs: [...inputs, projector.fuel], outputs };
}

# Model The Domain

Represent legal states, transitions and ownership directly, so invalid states and scattered rules have nowhere to live.

Identify legal states, forbidden combinations, transitions, ownership and access patterns. Choose the smallest structure that expresses them: variants for alternatives, a transition model for lifecycle, a map for keyed lookup, a queue for ordered work.

Carry required data with its state: pending, failed(error), complete(receipt). Centralise transition rules instead of synchronising flags across consumers. Group repeated domain knowledge under one owner; execution phases alone do not define ownership.

Parse or migrate persisted and external representations into the model. Types cannot retroactively make stored invalid states valid.

Verify allowed and rejected transitions through the public behaviour, including restoration and failure. Keep boring local code when a proposed abstraction removes no invalid state, repeated rule or lifecycle risk. No framework is required.

Distinct from: [type-system-discipline](type-system-discipline.md) (making the compiler enforce distinctions the model already names), [parse-at-the-boundary](parse-at-the-boundary.md) (untrusted or persisted data enters and must be validated), [derive-from-one-owner](derive-from-one-owner.md) (one fact computed or stored in two places).

Done: each state carries its data; transitions are centralised; allowed and rejected transitions are tested.

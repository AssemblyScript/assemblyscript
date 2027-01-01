// Closure environments: compiler-generated runtime support.
//
// A closure captures variables from enclosing scopes. Captured values
// live in a ClosureEnv, a managed object, so the GC traces them through
// the ordinary __visit_members machinery. Each captured variable has
// its own ClosureSlot<T> (typed field, so tracing is exact); the env
// holds them in a heterogeneous Array<ClosureSlotBase> and links to the
// enclosing env through `parent`.

export abstract class ClosureSlotBase {}

export class ClosureSlot<T> extends ClosureSlotBase {
  value!: T;
}

export class ClosureEnv {
  parent: ClosureEnv | null = null;
  slots: Array<ClosureSlotBase> = [];
}

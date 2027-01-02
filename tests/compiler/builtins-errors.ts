// Non-generic builtins should reject explicit type arguments.
unreachable<i32>();

// Invalid type arguments should not be reported again as missing.
sizeof<Missing>();
sizeof<i32, i32>();

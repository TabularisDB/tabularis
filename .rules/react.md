# React Rules
1. **Exhaustive Deps:** Always provide all dependencies to `useEffect`, `useMemo`, and `useCallback`. If a function is a dependency, ensure it is wrapped in `useCallback` or defined inside the hook.
2. **Sync State in Effects:** ESLint fails on `setState` called synchronously inside `useEffect`, because it causes cascading renders. Use `useMemo` for derived state, or initialize the state directly.
3. **Fast Refresh Compatibility:** ESLint fails when a file exports components (contexts included) together with helper functions. Move the helpers to a utility file.
4. **Library Safety:** Be aware of incompatible libraries with the React Compiler (e.g., `useReactTable`). Do not wrap their return values in `useMemo` if the library manages its own internal memoization or returns unstable function references.

module.exports = {
  content: ["./src/api/admin/ui/**/*.ts", "!./src/api/admin/ui/styles.ts", "!./src/api/admin/ui/collectionStyles.ts"],
  corePlugins: { preflight: false },
  // Utilities toggled by Alpine expressions at runtime.
  safelist: ["line-clamp-2", "line-clamp-5", "line-clamp-6", "pointer-events-none", "opacity-50"]
};

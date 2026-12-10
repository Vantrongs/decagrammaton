// Keep @vue/shared's module-level process.env reads out of the SES guest.
export function camelizeProp(name: string): string {
  return name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
}

# Changelog of @caisson-sh/migrate

## 0.3.0 (not released yet)

- SQL files in `src/migrations` of a package were not found, and a wrong path was passed over in silence. `src/migrations` is now read when a package has no `migrations` folder, and a package folder that does not exist throws. An existing database can now stop with `checksum drift`, because files that were passed over before are found. Then pass the released order, see below.
- `assembleSelected` takes the order of your last release as an optional second argument. Then the numbers of the files already applied stay the same when you add a package. What to do: pass the `ledger` from your saved `schema_version.json`. If that file was written before 0.3.0, assemble once with your old versions and pass that `sequence`.
- When a rollback fails, the database connection is thrown away instead of going back to the pool, and you get the original error.

Earlier versions: see the changelog inside the package on npm.

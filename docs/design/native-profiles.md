# Native agent profiles

Factory stores ordered references per role and a set of sensitive native IDs
in factory-config. References distinguish a Paseo ID from a legacy Factory
name. Paseo owns the launch settings and supplies them on every route read.
Names are display labels and a CLI convenience. A duplicate CLI name requires
the ID. An unresolved ID remains visible in its list and is skipped.

Existing priorities and slot presets stay readable during migration. Until a
role list is edited, it reads its old order. The editor allows native and legacy
entries to coexist during replacement. Slot presets remain compatibility data
for existing tabs and older enrollment paths. Scope and agent metadata stay
intact. An explicit legacy selector uses `legacy:<name>`; an unresolved native
selector cannot select a legacy entry. Fresh installs have empty role lists.

Use the native agent creation API for systemPrompt, mode ID, thinking option ID,
provider options and feature values. Keep Factory role prompts in their current
delivery paths. The Paseo 0.23.0 run CLI only exposes provider, model, mode and
thinking. Factory worker start is the complete launch path. Notes, icon and
color are profile editor data.

Muse and provider families already marked sensitive require the existing public
scope and sanitized context checks. A Factory sensitivity marker can tighten
admission. Legacy account pins remain readable for stored installations and
native profiles have no pin. Keep quota strategy and activation policy because
they change runtime decisions independently of launch settings.

Remove the Factory profile editor and model mutation commands. Keep the route
inspection commands. The settings editor points to Paseo Agent Profiles. Copy
into Paseo is out of scope and migration never writes native profiles. Back up
factory-config before upgrade and restore it for rollback.

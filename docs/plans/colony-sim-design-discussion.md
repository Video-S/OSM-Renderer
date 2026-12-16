# Exploratory design — Regional colony simulation and A-Life-inspired world

**Recorded:** 2026-11-26  
**Updated:** 2026-12-13  
**Status:** Authoritative record of this design discussion and agreed product direction; not a finalized game design or approved implementation plan. Explicit owner decisions take precedence over exploratory proposals and older notes.  
**Related:** [Persistent regional simulation](./persistent-regional-simulation.md) (earlier proposal, originally framed around Atom Zombie Smasher).

## 1. Change in game direction

The owner is moving away from an Atom Zombie Smasher-like game. Another developer has already executed that concept well. The emerging direction is a colony simulation set in real-world geography, initially Overijssel. Zombies remain a possible threat, not a settled requirement or the principal gameplay mechanic.

The player makes use of existing buildings and places, constructs around them, manages colony production and needs, establishes outposts or other colonies, and arranges trade and supply lines. The term occupation is not yet a defined gameplay mechanic; see section 10. The geography should be economically meaningful rather than merely a combat backdrop. For example, an industrial estate, agricultural area and residential neighbourhood could offer different opportunities for settlement and specialization; these are illustrative possibilities, not finalized mechanics.

## 2. Colonies and economies

The owner confirmed that both relatively self-sufficient colonies and regional economic interdependence fit the concept. Interdependence applies wherever other economies exist: in solo play these may simply be the player's own colonies; with friends, the network can include their colonies as well.

Working design principles discussed:
- Colonies are economic organizations with production, consumption and needs; resources belong to specific inventories, not a colony-wide spendable pool. Geographic boundaries are not required by the current design.
- Players may control several settlements or outposts, potentially with different specializations.
- Resource transfers should have meaningful origins, destinations, travel times and transport constraints.
- Geography and existing infrastructure influence settlement location and logistics.
- Simulation continues in areas that are not being rendered.
- The same underlying economic model should support solo and cooperative play; ownership, access and trade rules are potential differences.

Neither compulsory trade nor AI-controlled economies have been specified. Production recipes, resources, colonist needs, population model, settlement boundaries, construction rules and combat are still open.

## 3. Client/server distinction

The owner wants a strict client/server distinction, potentially enabling friends living in Overijssel to join the same world. Multiplayer is a desired possibility rather than a commitment to a specific protocol, server stack or game mode.

Proposed responsibilities:
- **Server:** authoritative entities, colony economies, inventories, routes, construction, interactions, simulation clock and persistent world state.
- **Client:** render the relevant geographic and gameplay state, handle camera/UI/input and submit player commands.

Simulation data residency and fidelity must not be coupled to a client's render-tile loading, eviction or batching policy. The owner has since specified persistent real-time progression while players are disconnected (section 13.1). This assumes the server is running; server shutdown, downtime recovery and catch-up semantics remain undecided.

## 4. A-Life-inspired two-layer simulation

> Historical proposal: the camera-triggered online/offline bubble described here is superseded by the observer-independent simulation direction in [section 16](#16-observer-independent-a-life-and-world-builder-boundaries--2026-12-13). The distinction between inexpensive and detailed execution remains useful, but observation must not determine authoritative outcomes.

The owner suggested an A-Life-like model: a virtual regional world with detailed "online" simulation instantiated in a local bubble around a player's presence (represented by their camera), and a regional view that displays simplified information from the "offline" model.

"Online" and "offline" here refer to simulation fidelity, not network connectivity.

| Aspect | Regional / offline | Local / online |
| --- | --- | --- |
| Coverage | Supported region, including unobserved areas | Server-selected relevant local areas |
| Agents | Graph positions, routes, tasks, travel times; possible aggregation | Individual spatial movement and interaction |
| Navigation | OSM-derived connectivity graph | Detailed local pathfinding and avoidance |
| Economy | Production, consumption, inventory, logistics | Same underlying economy with detailed execution where relevant |
| Combat, if included | Abstract resolution, if appropriate | Detailed spatial interactions |
| Geometry | No need for render meshes | Collision and navigation representation |

These are candidate layers, not a prescribed update-frequency hierarchy. The intention is one persistent authoritative world, not two independent simulations with conflicting inventories or duplicate agents.

The camera may request local activation, but the server decides fidelity using gameplay relevance and resource constraints. Important events may require detailed simulation even without an observing player. Regional view must not activate detailed simulation over the whole visible region. Overlapping player bubbles should refer to a single authoritative local simulation, not separate instances of the same settlement.

A critical invariant is continuity when crossing fidelity boundaries: retain agent identity where relevant, position/route progress, destination, current task, cargo/inventory, ownership and causally relevant events. Changing the camera should not itself create resources, duplicate agents or unfairly change outcomes. Exact equivalence between abstract and spatial movement/combat remains an open design problem; define intended semantics before implementation.

## 5. Geographic graph and detailed navigation

The owner expects a virtual graph derived from OSM to support simulation of many agents without loading their rendered environments.

Explore a dedicated simulation-specific baked dataset, sharing geographic coordinates and stable feature identities with the renderer but independent of render tile partitioning:
- Roads and pedestrian routes, with grade separation and connectivity respected.
- Building footprints, access points and relevant geographic features.
- Traversability and obstacles where useful for local navigation.
- Links between regional graph edges and local navigation areas.

Keep the static geographic graph separate from mutable gameplay restrictions such as barricades, blocked or destroyed roads/bridges, construction and territorial access. These changes should influence routing without rebaking the source OSM data.

Regional routing may use graph edge IDs, progress and travel time rather than frame-by-frame movement. Local navigation may require a navmesh, grid, flow fields or other spatial algorithms accounting for obstacles and player-built structures. The particular algorithms and representations are not selected.

Illustrative example: a supply convoy travels from Enschede to Almelo via abstract graph progression. Near a settlement requiring detailed interactions, it transitions into local movement, navigates around obstacles and reaches its warehouse. Its cargo, task and route remain continuous across the handoff.

OSM's available tags and footprints do not establish reliable building capacities, occupancy, interior layouts, production capabilities or all actual access points. Gameplay abstractions and additional sources may be necessary.

## 6. Rendering implications and the unresolved navigation requirement

> Historical discussion: references below to activation of local simulation on camera arrival are superseded by section 16. Client preparation may request geographic assets and authorized state, not change how the authoritative world evolves.

The project began with a detailed real-world map renderer, but the new game concept does not necessarily require identical geographic geometry at all zoom levels.

The owner explicitly questions how smooth and granular map navigation needs to be. Three operational scales were discussed:

| Scale | Main purpose | Candidate visual detail |
| --- | --- | --- |
| Local | Occupation, construction, colonists, defence | Detailed buildings and surroundings |
| Settlement | Production, infrastructure, expansion | Recognizable buildings and transport networks |
| Regional | Trade, expeditions, supply lines, other colonies | Simplified geography, routes, settlements and threats |

The earlier candidate architecture of two representations is now the agreed working direction (section 15): a detailed local 3D renderer and a lightweight regional 2D vector map. Explicit mode switching is acceptable; continuous zoom between representations is not required. Smooth movement within a local online bubble is desirable; seamless full-detail navigation across all of Overijssel is not yet a settled requirement. Regional views might show abstract agent or convoy positions without instantiating detailed movement.

This may enable smaller local streaming units and avoid replacing equivalent detailed geometry merely to change batching resolution. This is a hypothesis, not a measured result or a decision to abandon the current renderer.

### 6.1 Clarified navigation requirement: regional-to-local travel with a polished transition

The owner clarified that streaming remains necessary. A player should be able to navigate the regional map, select or approach an event, and enter its detailed local environment with a somewhat seamless transition. The owner explicitly accepts a loading screen concealed or presented through a deliberate visual transition (for example, a fade, camera animation or stylized transition). Completely invisible loading and uninterrupted full-detail zoom across the region are not requirements. Smooth local navigation and responsive regional navigation remain goals; distant jumps need not stream detailed geography along the intervening route.

Illustrative interaction:
1. The player notices an event or another colony on the lightweight regional map and selects a destination.
2. Destination preparation begins immediately, overlapping camera movement where possible. Detailed geographic assets stream in while the server independently prepares or activates the relevant local simulation.
3. The client presents detailed local geography and individual agents when the corresponding data is ready, allowing local interaction.

An explicit destination is a stronger prefetch signal than inferred camera velocity alone. Free navigation should remain possible, but selecting an event provides a useful opportunity to prioritize the destination.

Candidate streaming principles:
- Keep the regional representation lightweight and readily available as a visual fallback.
- Stream local detail in relatively small, bounded units, prioritizing the destination and visible coverage.
- Use the regional representation as a possible visual fallback while local coverage prepares, or use an intentional loading transition. Avoid accidental blank views; do not require the full-detail region to become resident.
- Keep client geometry readiness separate from authoritative server simulation readiness. Rendering completion must not control world progression.
- Coordinate the transition so detailed interactions are enabled only when the necessary authoritative state is available. The precise visual handoff, readiness criteria, acceptable loading duration and cancellation behavior remain design questions. Destination preloading is desirable for reducing waits, not a requirement that every transition complete without visible loading.

This preserves the usefulness of existing asynchronous preparation, cache management, prioritization and frame-budgeted scheduling. It does not imply that the current uniform-resolution atomic swap is the required mechanism for switching between strategic and local representations.

### 6.2 Resource headroom and static asset distribution

> Historical planning: the owner subsequently decided to cancel TKT-045 and TKT-046 rather than pursue speculative headroom or asset-distribution work. See section 16.5.

The owner agreed that renderer resource headroom and geographic asset distribution deserve architectural attention before relying on a minimal gameplay prototype, which may not represent the eventual product's workload.

A future renderer should reserve meaningful CPU, GPU and memory capacity for agents, animations, construction, UI and other gameplay workloads. Evaluate representative synthetic workloads without requiring finalized gameplay mechanics. No numerical headroom targets have been selected.

Localhost streaming benchmarks do not establish multiplayer asset-delivery performance. Investigate immutable, versioned geographic packages that clients can download or cache across sessions, separately from live authoritative gameplay state and updates. Client and server must agree on the geographic dataset identity. Distribution, cache invalidation, storage limits and installation versus browser caching remain open decisions.

The owner agreed to work toward a renderer supporting this revised goal. After F2, the proposed development order is: evaluate a lightweight regional representation, integrate regional-to-local navigation and destination preparation, investigate static asset distribution and persistent caching, then validate resource headroom under representative synthetic gameplay workloads. The sequence is a proposal, not an approved set of tickets or authorization to begin a replacement renderer.

## 7. Relationship to ongoing renderer work

TKT-041 introduced uniform-viewport hierarchical render batching; F1 improved several severe frame-time stalls but large-resolution activation remained slow. F2 closed on 2026-11-27 with owner-accepted improvements to transition latency, although frame pacing remains mixed, concurrent preparation increases peak accounted memory, and large consolidated tiles remain indivisible payloads. The owner has mentioned some unspecified issues with the new map; these have not been diagnosed. See [current status](../STATUS.md) and [current architecture](../architecture/overview.md) for implementation details.

The existing pipeline remains useful as a reference and local-rendering foundation. Further uniform full-detail hierarchy optimization is deferred. Rendering batch size, storage/delivery granularity and simulation partitioning need not be identical.

The discussion suggests reviewing game requirements before another major rendering redesign. If regional visual fidelity is not needed, a deliberately simpler strategic representation may be a better fit than streaming the same geometry at multiple batch sizes. Keep existing renderer correctness and performance work valuable and reusable.

## 8. Open questions for a future design session

> Earlier questions about observer-triggered bubbles and fidelity handoffs should now be interpreted in light of section 16; camera-dependent simulation activation is no longer the intended model.

- Refine the planning-oriented gameplay loop and unattended operation rules; real-time 1:1 progression is now the chosen direction (section 13).
- How detailed must local building occupation, construction and colonist behaviour be?
- How much continuous local camera movement, and what transition to regional view, feels appropriate?
- What determines online bubble size, activation, deactivation, retention and server resource limits?
- How are graph-to-spatial handoffs and equivalent economic/combat semantics validated?
- How are agents, convoys and colony tasks represented at each fidelity level?
- How do dynamic construction and road closures update local navigation and regional connectivity?
- How should player permissions, cooperation, trade, persistence, reconnects and server downtime work?
- Which geographic data is necessary for gameplay, and which details can be omitted from rendering?
- What threats (including possible zombies) best serve the colony and logistics mechanics?

## 9. Scope guard

This is the authoritative record of this discussion, including agreed requirements and explicitly identified exploratory ideas. It is not a formal ADR, finalized game design, approved ticket or commitment to an engine, server language, networking implementation or pathfinding algorithm. Update this document as the owner clarifies the direction; do not treat superseded discussion wording as an active requirement. Do not start gameplay implementation, a simulation bake or a renderer replacement solely on the basis of these notes. No existing ticket status is changed.

## 10. Gameplay design discussion — 2026-11-27

This section records the latest owner decisions and exploratory ideas. It refines earlier wording about occupation, colonies and gameplay. It does not finalize mechanics or authorize implementation.

### 10.1 Player agency and core loop

- The player plans operations and observes their execution. Success should depend on planning and management, not RTS-style direct unit control, reaction speed or micromanagement.
- Begin with a group of autonomous agents at a selected real-world starting location. Whether initial setup includes one or several buildings is open.
- Agents independently satisfy basic needs, consuming resources. Early acquisition can rely on looting and scavenging; later operations can establish production, transport and construction.
- The intended control model is configurable tasks/jobs. Examples include producers, transporters, builders, security personnel, scouts and looters. Configurable responsibilities, not direct control of movement or combat, are the working direction.
- Security assignments may specify checkpoints, patrol routes and shifts. Production assignments may specify shifts, roles, input and output inventories. The precise assignment model, priorities and amount of automatic delegation remain open.
- Mismanagement may lead to unreliable agents: for example, exhausted personnel may fail to carry out an assignment. The desired challenge is planning for such systemic consequences, rather than arbitrary failures. Agent empathy, attachment and interpersonal relationships are not committed systems.

### 10.2 Population and pressure

- Design around hundreds of individually simulated agents, not cities of thousands, tens of thousands or hundreds of thousands of colonists. This is a target scale, not a measured capacity or a hard numerical cap. The exact per-colony and total multiplayer populations are open.
- Recruitment, population growth, long-term success conditions and progression remain undecided.
- Zombies are a candidate source of pressure, not a requirement. Other colonies, including other players, are also potential sources of pressure and interaction. No threat or combat system has been finalized.

### 10.3 Localized economy and production

- Every resource must have a logical storage location. No globally spendable resource pool of the Age of Empires/StarCraft type.
- Resources do not need to exist as individually rendered or physically simulated objects. Inventories, cargo and production inputs/outputs can be abstract quantities. Transfers nevertheless require actual movement between locations.
- Agents carrying resources retain their cargo and destination in the regional abstraction as well as local simulation. Storage capacities, resource units, reservation rules, production recipes and automatic local distribution versus explicit supply routes are open.
- Basic production should generally be achievable at most starting locations given the necessary inputs and investment. Players should be able to choose familiar locations such as their home or workplace and make them viable, while strategic location choices improve their prospects.
- Existing specialized buildings can offer production advantages compared with conversions. Some rare resources may require particular production capabilities. A specific resource list, conversion costs, production requirements and geographic constraints remain exploratory.

### 10.4 Buildings, occupation and security

- Do not require detailed procedural interiors, indoor navigation, room layouts or individual workstations for the current design. Internal activities can be abstracted; agents should still visibly approach and enter buildings and leave when appropriate in the local view.
- Buildings should have a primary purpose, with secondary capabilities where appropriate. A home can support sleeping, cooking and some limited storage. Dedicated facilities and building conversions are possible as operations develop. Exact capacities and specialization rules are open.
- Avoid prematurely defining occupation/control as a binary territory or safe-zone mechanic. The owner questioned what occupation should actually mean: designation, assigned jobs, active production, access, modification, or map presentation. These must not be conflated.
- A candidate model separates persistent building configuration/modifications, access, scheduled activity, inventories and actual security conditions. A building need not be continuously staffed merely to remain configured or retain modifications. Ownership and multiplayer permissions are distinct questions still to be designed.
- Security is an area operation, not a mandatory permanent guard at every building. Patrols, checkpoints and schedules are intended to matter. The owner does not want restrictive safe zones to determine where operations are allowed.
- Concrete example: a production site may be left unattended overnight while threats approach it. Security personnel could be scheduled to arrive before the morning production shift. Workers then travel to the site according to their schedules. The player chooses how to organize this rather than being required to maintain continuous territorial coverage. The detailed rules for detection, clearing, entry, delay, retreat and failure are not yet selected.
- Whether a colony has any formal spatial boundary, and how disconnected facilities are grouped, remain open. Do not equate economic affiliation with geographic control.

### 10.5 Regional and local representations

- The local map has a substantially clearer purpose than the regional map: observe individual agents, buildings and operations in their detailed geographic environment.
- Regional simulation must still respect geography. A transporter travelling between locations should have a real route through the OSM-derived network, with meaningful travel progress and cargo. A* or a similar routing algorithm is a candidate, not an algorithm commitment.
- Local agents must visibly carry out movement and activities; abstract travel is not a substitute for local execution. The regional view may represent moving agents or transports as abstract icons driven by the same authoritative state.
- The regional map is intended to support observation and larger-scale planning (e.g. configuring regional supply routes). A 2D vector representation has since been accepted (section 15); its precise visual detail, available information and editing controls are not settled. Avoid designing its renderer in isolation from these gameplay requirements.
- The A-Life-inspired distinction is fidelity, not existence: the same agent, task, cargo and route must remain continuous between representations. Detailed and abstract execution must not independently advance the same activity or create inconsistent economic outcomes.

## 11. Technical feasibility and architecture implications

The discussion identified a plausible fit with the current renderer, not proven simulation performance. Current repository architecture (see [architecture overview](../architecture/overview.md)) supplies an immutable, spatially indexed OSM source, geographic feature metadata, projected coordinates in the baked path, graph-informed road/rail rendering, selectable buildings, baked static geometry, worker-based preparation and streaming. It does not implement gameplay, a validated region-wide routing network, local pedestrian navigation, an authoritative simulation server or agent rendering.

### 11.1 Reuse and remaining work

| Existing foundation | Potential gameplay use | Limitation / missing work |
| --- | --- | --- |
| Canonical OSM SQLite store and feature tags | Building catalog, resource/production opportunities, geographic context | Tags and footprints do not establish reliable interiors, inventories, capacities or actual production capability |
| InfrastructureGraph and grade-separation logic | Input to regional routing and local connectivity | Render-oriented, independently synthesized per shard; no validated global navigation connectivity, travel/access rules or cross-shard routing guarantee |
| Aligned UTM coordinates and feature metadata/picking | Associate simulation objects with buildings, roads and map selections | Define snapshot-qualified stable gameplay IDs, mapping and coordinate contracts; do not identify gameplay objects by mesh or tile lifetime |
| Baked detailed geometry, shared materials and BVHs | Local scene, selection, overlays and spatial queries | Render meshes are not inherently collision/navigation data; merged buildings require an explicit strategy for showing mutable modifications |
| Asynchronous tile preparation and streaming | Destination loading, local camera movement, bounded residency | Gameplay headroom and multiplayer asset distribution are unproven; consolidated full-detail hierarchy is not automatically suitable for a strategic map |
| Existing HTTP client/server split | Delivery of immutable geographic data | Authoritative simulation, commands, state synchronization, persistence and multiplayer permissions still need to be built |

A dedicated simulation bake derived from the same immutable geographic snapshot remains the working architectural proposal. It could contain compact regional connectivity, building footprints and semantic records, plausible access locations, traversability and local navigation inputs without loading expensive visual geometry on the server. Regional routing and local obstacle-aware movement should interoperate; dynamic changes such as barricades and blocked routes need mutable overlays. No navigation representation (navmesh, grid, flow fields or hybrid) has been selected.

Keep persistent building, inventory, job, schedule and agent state independent of render tile residency. The client can project authoritative state onto static geography and display dynamic overlays or entities. The server decides simulation fidelity and handles overlapping local areas; the camera and tile completion must not dictate whether time or economic activity progresses.

### 11.2 Expected difficulty and evidence limits

- Inventories, basic needs, building configurations, production and scheduling are expected to be comparatively inexpensive computationally; event-driven progression is a candidate for activities that do not need continuous updates.
- The more substantial engineering challenges are job arbitration and autonomous behaviour under competing needs, pathfinding and avoidance, changing obstacles, threat perception, coordinating shifts and resource reservations, and fidelity handoffs.
- The morning-security example is a useful future scenario for reasoning about scheduling, travel, readiness and failure. It is not yet an implementation specification or test acceptance contract.
- Hundreds of agents appear plausible on the current stack, but no gameplay workload has been measured. Rendering benchmark success does not prove simulation throughput, resource headroom, synchronization cost or large threat populations. Multiple detailed areas in multiplayer may increase the load.
- No current evidence requires an engine or language migration. Retaining the existing stack is a reasonable working hypothesis, not a final technology decision.

## 12. Design-first direction before further renderer architecture commitments

**Owner priority (2026-11-27):** Figure out what the game should actually do, then determine how the renderer, streamer and supporting systems must be built around those requirements. The owner expects significant further thought; technical feasibility does not settle the design. **2026-12-12 update:** the discussion now supports drafting a preliminary system architecture (sections 13–14), without requiring every game mechanic to be finalized first.

The owner has now accepted a 2D vector map as the regional representation (section 15). Its styling, content selection, planning interactions and technical implementation still need definition. Continue exploratory game design alongside architecture definition; this is not authorization to start implementation. Preserve existing renderer work and its known limitations; the local map is comparatively well understood.

Questions to refine before committing to major implementation choices (some now have a working answer in sections 13–14):

- Which activities, information, decisions and feedback belong in local versus regional play? Refine the now-agreed distinction between known geography, acquired intelligence and actual world state (section 13).
- How are jobs configured, assigned, scheduled, interrupted and resumed? What makes a plan fail, and what should the player be able to diagnose?
- What are the needs, resources, storage, production, building capabilities, progression and threat mechanics that must be supported?
- What movement, access, security and construction semantics require spatial precision? What can be resolved without detailed geometry?
- What fidelity transitions, camera navigation and destination preparation are necessary for the actual gameplay? A polished loading transition remains acceptable; continuous full-detail regional zoom is not a requirement.
- What simulation data must be globally available, what local detail is needed, and how should simulation partitioning, static asset packages, network delivery, render batching and cache residency differ?
- How much client and server resource headroom is required for representative agent, animation, UI, construction and multiplayer workloads?

Use these answers to derive requirements for local geometry and streaming, regional representation, static asset delivery, simulation baking, state synchronization and resource budgets. Only then select architecture and define scoped implementation work. The previous renderer-first development sequence in section 6.2 is a candidate technical sequence subject to this design-first gate, not a current task list.

No gameplay implementation, new bake, renderer redesign or ticket status changes are authorized by this discussion.

## 13. Gameplay design continuation — 2026-12-12

This section records the owner's latest decisions and working preferences, following the earlier design discussion. Examples and architectural suggestions are distinguished from confirmed direction.

### 13.1 Real time and persistent operation

**Owner direction:** one real-world minute corresponds to one in-game minute. The colony runs on the server and continues to simulate while the player is away. Gameplay can be slow and need not demand continuous engagement.

- Design around persistent, unattended operations rather than isolated play sessions or a requirement for continuous supervision.
- Configurable shifts, logistics and autonomous responses must be meaningful over real elapsed time. Real geographic distance and travel duration should matter to planning.
- World progression must not depend on connected clients, browser frame rates, camera location or loaded render tiles.
- The intended clock rate is 1:1. This does not imply a particular simulation tick rate, nor does it settle administrative pause, maintenance, server shutdown/catch-up or time-of-day/calendar mapping.
- Operational history, reconnect state and summaries of disruptions are natural requirements of this model: the player must be able to understand what happened while absent. Exact retention, notification and reporting policies are not selected.
- A central design challenge is making reasonable absences viable without eliminating meaningful failure. Offline protection, grace periods, conditional responses and other balancing mechanisms have not been chosen.

### 13.2 Maintaining operations under environmental pressure

**Owner direction:** satisfaction should come not just from building a colony but from keeping it running and safe while its environment changes. Prefer relatively stable but fluctuating danger over a compulsory, progressively escalating race against time.

Zombies remain a favoured candidate because simple, predictable individual behaviour suits a planning game. They are not yet a finalized threat system. Other colonies remain relevant potential sources of pressure and interaction.

The owner proposed an attraction mechanic in which increasing colony size and human activity attract zombies. The working design hypothesis is that activity creates exposure as well as economic benefits. Machinery, vehicle traffic, construction and defensive activity are illustrative possible sources, not approved attraction rules.

- Safety may reach temporary stasis, but requires ongoing investment. Do not equate clearing an area or owning a building with permanent security.
- Staffing security has an economic opportunity cost. A sustainable arrangement should be possible, but continued safety depends on maintaining the operation.
- Regional migration of existing zombie populations and spatial density/attraction fields were suggested as possible ways to represent environmental dynamics without continuously simulating every zombie in detail. Neither is selected; spawning, migration, perception, population limits, combat and fidelity semantics remain open.
- Additional pressures such as seasonality, resource depletion and equipment failure are brainstorming candidates, not required mechanics.

### 13.3 Player knowledge and scouting

**Owner-endorsed direction:** real-world geography can remain known while knowledge of its current condition depends on scouting and observation. This is not necessarily traditional RTS fog of war.

Distinguish three separate concerns:

- Geography: static roads, buildings, waterways and other geographic features.
- Intelligence: what a particular player or authorized group has learned about resources, threats, building condition or other colonies; observations may become stale.
- Actual world state: authoritative current conditions, which may change without the player knowing.

The regional map should support intelligence and risk assessment in addition to observation and potential large-scale planning. Reliable observation, previously scouted areas and unknown conditions are candidate representations. Exact visibility rules, information sharing, observation ranges, stale-information presentation and scouting mechanics remain open.

Architectural consequence: the server must distinguish actual state from authorized player knowledge. Live entity updates, queries, reports and planning estimates should not inadvertently reveal undiscovered information. A visible map or a camera request is not automatically permission to know everything in that area. Clients may receive known static geography independently of filtered dynamic state.

### 13.4 Planning, observation and feedback

**Owner direction:** the player should be able to plan quite well and then see how the plan holds up to reality. This reinforces the non-RTS, configurable-operation model from section 10.

The working loop is plan, execute, observe, evaluate and adapt.

Planning tools should support useful forecasts such as route duration, staffing requirements, transport capacity and expected throughput under stated assumptions. Realized results should be distinguishable from estimates. A player should be able to diagnose whether an operation was poorly planned or was disrupted by unexpected circumstances.

Possible feedback includes planned versus actual deliveries, journey durations, staffing and production, plus explanations of delays or failures. Forecast accuracy, uncertainty presentation, calculation methods and the exact metrics remain open. Estimates should rely on authorized player knowledge rather than omniscient server information.

Configurable standing instructions (e.g. suspend an operation when conditions become unsafe, or prioritize replenishing critical stock) were suggested as a way to make unattended operations resilient. The scope of conditional behaviour, policy expressiveness and whether this becomes a rule editor are unresolved; do not assume a general-purpose scripting system.

### 13.5 Construction and mutable geography

The owner is interested in constructing barricades and other defences, potentially storage shacks and infrastructure such as collection or pickup points for labour and goods. The full construction system is still a vague concept, not a finalized feature list.

The preliminary architecture must accommodate mutable spatial objects without requiring the static geographic dataset to be rebaked for ordinary gameplay changes. Candidate layers:

| Layer | Examples |
| --- | --- |
| Immutable source geography | Existing roads, buildings and waterways |
| Mutable building configuration | Production capabilities, designated storage, modifications |
| Dynamic constructed objects | Barricades, defences, storage shacks, pickup points |

Dynamic geometry, interaction/picking, persistence and navigation should be able to reflect these objects. Changes that obstruct movement should be reflected in local traversability and, where relevant, regional routing. Localized navigation updates and mutable overlays are candidates; no algorithms have been chosen. Destruction or alteration of existing buildings/roads, construction granularity, placement rules and collision requirements remain open. A pickup point may be a logical location rather than a physical structure.

### 13.6 Observable execution as gameplay

**Owner direction:** seeing the planned operations actually happening is a major part of the fun. The local view should show agents carrying out the activities they have been assigned. Production and other internal activities need not be individually animated.

Illustrative observable activities include commuting, patrols, shift changes, collecting and transporting goods, entering and leaving facilities, construction and responses to environmental disruptions.

The requirement is broad visibility of meaningful operational execution, not a commitment to full physical simulation of every action, detailed interiors or individual resource objects. Section 10's building-interior and inventory abstractions still apply.

Retain the A-Life-inspired working model: abstract execution where detailed simulation is unnecessary while preserving the underlying tasks, identities, movement progress, cargo and consequences. Section 16 clarifies that this abstraction must be independent of observation. The local view should present coherent detailed execution when observed, and regional representations should reflect real activities rather than independent decorative animation.

The exact split between continuous spatial simulation, graph-based progression and always-abstract activities remains to be specified. Camera observation must not itself grant an advantage or invalidate a plan. Exact equivalence of outcomes across simulation fidelities is an unresolved engineering/design problem, not an already demonstrated property.

## 14. Preliminary technical architecture readiness — 2026-12-12

> Historical assessment: section 16 updates the simulation-fidelity and development-sequencing assumptions. This is not authorization for new implementation.

The current requirements are sufficient to outline the architecture of the complete game around the implemented renderer. This is a working assessment from the discussion, not owner approval of a particular architecture, algorithm, stack or implementation sequence.

### 14.1 Separation of responsibilities

Three independent axes must remain separate: rendering fidelity, simulation fidelity and player knowledge. Geography can be visible without its current condition being known; activities can continue without detailed rendering; an unobserved area can require detailed simulation for gameplay reasons.

Candidate system responsibilities:

| System | Requirement |
| --- | --- |
| Canonical geographic source and contracts | Versioned snapshot identity, stable geographic IDs, shared projected coordinates and semantic source data |
| Simulation-specific geographic preparation | Routable regional connectivity, building records and access locations, traversability and local navigation inputs independent of render batching |
| Authoritative simulation server | Persistent real-time clock, agents, configurable tasks, shifts, economy, localized inventories, construction and environment |
| Navigation and simulation fidelity | Regional route progression, local movement, dynamic restrictions, coherent handoffs and shared local areas |
| Persistence and synchronization | Durable world state, consistent identity, reconnect snapshots and updates, independently running server |
| Intelligence and permissions | Authoritative knowledge tracking, player-specific filtering and safe information sharing |
| Planning and operational feedback | Estimates, assumptions, actual outcomes, diagnostic history and unattended-operation reports |
| Local rendering | Existing static detailed geometry plus visible dynamic agents, activities, construction and game-state overlays |
| Regional rendering | Lightweight 2D vector representation of known geography, authorized intelligence and ongoing operations; regional route, exploration and security planning; exact styling and implementation open |
| Static asset distribution and streaming | Versioned packages, cache/residency policies, destination preparation and bounded resource usage independently of simulation progression |

The server should not require visual meshes merely to advance the simulation. The client should not own authoritative economic progression or environmental outcomes. Static geometry delivery and live gameplay state have different lifetimes and consistency requirements.

### 14.2 What can be specified now and what needs exploration

Relatively well-defined foundation requirements include common geographic contracts, a simulation-specific geographic bake, regional routing, client/server separation, persistent progression, static asset distribution and local rendering of dynamic activities. This is readiness to specify interfaces and requirements, not proof of feasibility or authorization to implement them.

Important design/engineering exploration remains for local navigation, agent task arbitration, fidelity transitions, construction semantics, player intelligence, forecasting, regional map interaction and presentation. Threat behaviour and combat remain particularly provisional. The scope of construction should be driven by gameplay rather than assumptions about what the renderer can support.

### 14.3 Architecture work and evidence boundaries

The next proposed step is a preliminary whole-game architecture, grounded in the agreed requirements and existing renderer. Identify data needs, authority boundaries, system contracts, persistent state, fidelity transitions and resource budgets before choosing implementation details. Derive renderer, streamer and simulation-bake requirements from these decisions rather than continuing full-detail hierarchy optimization by default.

Use representative synthetic workloads and deterministic validation to establish CPU/GPU/memory headroom, server capacity, routing correctness, state continuity and networking/asset-delivery costs. Actual performance for hundreds of agents, multiple active local areas and any large environmental threat population is unproven. Real-time 1:1 progression removes accelerated game-time throughput as a current requirement but does not guarantee sufficient performance.

This section does not supersede the scope guard in section 9. No code change, new bake, formal ADR, finalized regional rendering implementation, approved ticket or implementation authorization follows from recording this discussion.

## 15. Dual-map direction and streaming implications — 2026-12-12

> TKT-042 through TKT-044 have since been accepted and closed; see [current status](../STATUS.md). The remaining optimization/distribution proposals are historical, not the next implementation steps (section 16.5).

This section supersedes earlier uncertainty about the broad regional representation and the need for continuous zoom between gameplay scales. It does not choose a rendering library, tile format, tile size, numerical camera limit or implementation schedule.

### 15.1 Agreed product direction

| Aspect | Local map | Regional map |
| --- | --- | --- |
| Representation | Detailed 3D geography and visible individual agents | Lightweight 2D vector map |
| Purpose | Observe and configure local operations | Regional observation, logistics, exploration, security planning and intelligence |
| Navigation | Geographic panning with continued local tile streaming; bounded zoom | Regional panning and zooming |
| Geographic detail | Existing detailed geographic environment | Selective, simplified geographic features; no need to represent bins, individual trees, small walls and similar incidental detail |
| Dynamic information | Individual activities, construction, operations and authorized local state | Operational symbols, routes and authorized intelligence; precise presentation open |

The owner explicitly clarified the local zoom requirement: the concern is the **zoomed-out limit**, not a restriction on zooming in. The player should be able to observe agents at approximately conventional RTS close-view scales (StarCraft / Company of Heroes were qualitative references). No numerical zoom limits or local coverage radius have been selected. Do not treat the local map as a fixed static patch or as a view restricted to distant neighbourhood-level observation. Ordinary local geographic streaming remains necessary.

A button or keypress switching between the two map modes is acceptable. Seamless continuous zoom between them is not required. Earlier acceptance of a deliberate loading transition still applies when entering a distant local destination. Camera state, exact handoff interaction and loading/readiness UX remain to be designed.

Regional planning should support defining routes between locations and planning exploration and security activities. A vector presentation does not imply a visually exposed full routing graph: display generalization and navigation connectivity are separate concerns. Roads, waterways, railways and selected building/land-use features are candidate visual layers, not a finalized schema. Rendered detail can be much lighter than the data used for route editing or authoritative routing. The known-geography / player-intelligence / actual-state distinction remains mandatory.

### 15.2 Streaming direction: retain mechanisms, reconsider policy

The owner suspects much of zoom-related hierarchical streaming may no longer be necessary. The discussion supports investigating retirement of automatic 1,024 / 2,048 / 4,096 m full-detail resolution switches from the main gameplay path. This is a proposed migration, not an instruction to delete code or invalidate the historical renderer.

- Retain the canonical snapshot, existing geometry bakes, tiled delivery, compressed transport, asynchronous worker preparation, feature metadata/picking, resource lifetime management, cancellation/backpressure, profiling and useful frame-budgeted scheduling.
- Retain spatial batching as an optimization candidate independently of zoom-based dataset selection. Retain ordinary runtime foliage/rail detail adjustments; these are not the same mechanism as full-viewport tile-resolution switching.
- Reassess the usefulness and cost of incremental GPU preparation, cache sizes and pipeline concurrency for local streaming.
- The intended simplification is to remove the gameplay dependency on multiple equivalent full-detail datasets, zoom-band prewarming, pending-resolution coverage gates and atomic full-viewport swaps. Destination-based preparation and local panning prediction remain potentially useful.
- Preserve the existing hierarchical renderer, benchmarks and acceptance history as a reference until a replacement is validated. Existing single-resolution mode is a useful starting point, not proof that all later optimizations already work identically in that mode.
- Render residency and resource release must be independent of authoritative simulation and player knowledge. A regional mode can release or limit retained detailed geometry; the exact retention policy should balance memory with return latency.

The current hierarchy retains active detail while preparing equivalent geometry in another batching resolution, increasing transient residency. Separate visual representations may avoid this duplication and reduce streaming complexity, but no memory, frame-time or loading savings have been measured for the proposed dual-map design. Smaller tiles are not universally better: existing consolidation benchmarks demonstrate a draw-call/overfetch trade-off. Do not fix final local tile dimensions before measuring representative coverage and dynamic scene workloads.

### 15.3 Remaining design and verification questions

- Local camera range and visible coverage on representative screens, close-view agent readability, and performance with dynamic entities.
- Regional vector source, data format, feature selection/generalization, rendering library, package size and planning interaction model.
- Common snapshot identity, coordinate transformations, stable feature selection/identity and destination handoff across both maps.
- Bounded local residency, preparation scheduling, explicit mode switches, cancellation and repeated switching without leaks or stale state.
- Static geographic distribution/cache strategy and the relation between storage, transfer, render batching and simulation partitioning.
- Resource headroom for gameplay, actual hardware and non-localhost asset delivery; no numerical targets have been selected.

Further full-detail hierarchy optimization remains deferred. No code change, rebake, new implementation ticket or formal deprecation of ADR-0015 through ADR-0017 is authorized by this record.

## 16. Observer-independent A-Life and world-builder boundaries — 2026-12-13

This section records the owner's revised direction after acceptance of TKT-044 and supersedes the earlier player/camera-triggered online/offline simulation bubble (sections 4, 6, 8 and 13–14 where applicable). It is a design record, not an implementation specification or authorization to begin gameplay.

### 16.1 One persistent world, independent of observation

**Owner direction:** do not inspect the live/local view or use player observation to determine simulation outcomes. Agents and environmental threats exist, move, work and interact whether or not a player observes them. We do not require a STALKER-style camera-triggered online bubble in which agents come to life only near a player. The local view visualizes what is happening; it does not make it happen.

- The authoritative server owns a single persistent world, including agent identities, positions or route progress, tasks, inventories, conditions, events, and threat interactions. The existing real-time 1:1 clock direction remains unchanged.
- Renderer mounting, camera position, zoom, render tile readiness and player connection/disconnection must not change authoritative progression or outcomes. The server may publish authorized state at different presentation resolutions without changing that underlying state.
- Distinguish rendering fidelity, simulation fidelity and player knowledge. Detailed visual access is not permission to reveal undiscovered information. Scouting and intelligence rules remain as described in section 13.3.
- Use the cheapest simulation representation that preserves the required causal semantics. Analytical movement, event-driven activities, sparse spatial updates, and gameplay-relevant refinement are candidates. Such choices must depend on world state and gameplay requirements, not observation. A computational partition is not a render tile or a player's online bubble.
- Visualization may interpolate motion and use cosmetic animations, but must not invent authoritative positions, interactions, deaths, resource production or threat outcomes.

**Target correctness invariant:** given identical initial state, timestamped player commands, random seed and simulation configuration, outcomes should be identical regardless of camera position, renderer activity or whether either view is mounted. A headless run is therefore a first-class validation target. Deterministic event ordering and randomness, appropriate numerical tolerances where necessary, and reproducible comparisons are engineering requirements to be designed, not properties of the current implementation.

### 16.2 Human agents: persistent tasks and meaningful navigation

The owner wants individual agents to be able to live somewhere, travel correctly to workplaces, perform assigned work, patrol, and respond to threats without requiring observation. Agent behavior need not involve expensive general-purpose planning on every update.

A candidate model is persistent agent state plus scheduled/event-driven tasks, task interruption and reassessment, on-demand routing, and spatial interactions. Illustrative daily execution: wake and satisfy needs, travel from home to a workplace, perform work and update its inventory/production, interrupt work if a threat arises, resume or reassign work when appropriate, patrol an assigned route, then return home and rest. This is not a fixed daily schedule or prescribed gameplay loop. Production and other abstract internal activities need not animate every physical action.

Different systems can operate at different frequencies. Illustrative engineering options, not selected rates:

| Concern | Candidate execution |
| --- | --- |
| Visual movement and animation | Client interpolation / render cadence |
| Authoritative movement | Analytical progression along a valid route or periodic spatial updates (e.g. 5–20 Hz where needed) |
| Threat detection | Spatially indexed periodic or event-triggered evaluation (e.g. 2–10 Hz where appropriate) |
| Task selection / interruption | Events or relatively infrequent evaluation (e.g. 1 Hz) |
| Hunger, fatigue, recovery | Periodic elapsed-time updates, potentially per simulated minute |
| Production, consumption and logistics | Scheduled events or periodic updates with authoritative inventory changes |
| Pathfinding and replanning | On demand, including relevant topology or threat changes |

An uninterrupted journey can be represented by departure time, speed, route and progress. Spatial conflicts, changes to traversability, and threats still require authoritative handling when they occur, including offscreen. Likely expensive operations include repeated routing, nearby-threat queries, congestion/avoidance, simultaneous interactions and dynamic navigation updates. Needs, work schedules and periodic accounting are comparatively simple in principle. Hundreds or thousands of agents are reasonable engineering hypotheses to investigate, not measured capacity commitments; larger populations require actual workload evidence.

### 16.3 Environmental threats and crowd movement

Zombies remain a possible threat rather than a finalized game requirement. The owner favors simple individual behavior and is interested in fluid-like population movement rather than complex per-zombie planning.

Candidate techniques include density/velocity or attraction fields, shared flow fields, lightweight individual particles and spatial indexing. Obstacles, barriers, navigable passages, congestion and human activity can influence movement. A field or aggregate population can be suitable when individual identity and precise position are not required by the game. If combat or another interaction requires individual positions, those positions and outcomes must be determined by the authoritative simulation, not by the renderer when a player arrives.

No specific crowd algorithm, grid resolution, particle count, attraction rule, population limit, combat model, or capacity target has been selected. Whether a continuum representation preserves all required encounter semantics is an open design question. Any refinement must preserve relevant population counts, movement, causality and outcomes independent of observation.

### 16.4 World builder and game as distinct responsibilities

The owner is considering separate development agents/projects for the world builder and the game. The preferred conceptual direction is a well-defined public interface between independently understandable systems. Repository separation, package boundaries, language, runtime and API signatures are not decided. A single repository with separate packages is one candidate; independent repositories are another.

| Responsibility | World builder / geographic SDK | Game / authoritative simulation |
| --- | --- | --- |
| Geographic truth | Versioned immutable source snapshot, stable feature IDs, projected coordinates, semantic data and provenance | References the same geographic identity; owns mutable gameplay state |
| Geographic preparation | Ingestion, topology/grade separation, building/entrance and barrier information, traversability inputs, baking and validation | Uses navigation inputs and applies dynamic restrictions, routes, tasks and interaction rules |
| Presentation | Local 3D and regional 2D, spatial picking, streaming, rendering APIs and lifecycle | Supplies authorized dynamic entities, operational overlays, player input and game-specific presentation |
| Mutable geography | Interfaces for visual/geographic overrides and spatial queries | Authoritative construction, destruction, obstruction, inventories and persistence |

The game should not need to understand OSM multipolygon reconstruction, road/railway junction geometry or tile streaming internals. The world builder should not need to implement colony economics, combat, agent AI or game-specific rules. A prospective public API could support geographic feature queries, location/coordinate conversion, spatial queries and picking, display of a geographic destination, dynamic presentation layers and geographic overrides. These are capabilities to investigate, not a finalized API.

Navigation must work independently of visual mesh residency. Roads crossing in projection do not necessarily connect; bridges, tunnels, waterways, barriers and access restrictions matter. Building footprints do not establish interiors, actual entrances, occupancy or suitability for work. Missing geographic information may need explicit inference or generated data with provenance. Immutable source geography and authoritative mutable changes must remain distinct, including navigation changes due to barricades or construction.

### 16.5 Development priorities and evidence boundaries

TKT-044 acceptance establishes a usable dual-map lifecycle, not completion of the world builder. The owner explicitly identifies incomplete local OSM tag support, regional building representation errors, and incomplete dataset rendering as remaining concerns. World-builder completeness and correctness are the current product concerns; no claim of complete geographic coverage is warranted.

The owner decided to cancel TKT-045 (local streaming simplification/gameplay headroom) and TKT-046 (versioned asset distribution/persistent caching): hypothetical gameplay workloads and speculative deployment requirements are insufficient justification for more infrastructure work. Do not interpret cancellation as authorization to begin gameplay. Existing implementations, historical benchmarks and reference modes remain valuable. Future work in those areas needs a new, demonstrated requirement and explicit authorization; ticket records/status are maintained separately.

A systematic audit of ingestion, source preservation, baking, and local/regional representation by feature/tag combination is a candidate way to identify gaps. Not every tag needs a visible representation; exclusions should be deliberate, and semantic information should not be lost simply because it is not rendered. The owner will evaluate the product further before defining the next ticket.

When simulation development is eventually authorized, headless correctness and representative actual workload measurements should drive design. Do not equate illustrative update rates, population estimates or crowd models with established feasibility. No new implementation, performance target, simulation bake, API refactor or repository split is authorized by this discussion.

## 17. World builder product boundary and unified navigation — 2026-12-13

This continuation records the emerging product direction and clarifies section 16.4. The owner is positive about these ideas but explicitly does not want to settle a roadmap yet. No milestone sequence, implementation ticket, package layout, API signature or navigation algorithm is approved by this record.

### 17.1 Geographic completeness and first product horizon

**Owner direction:** aim to render the entire province of Overijssel, not just the current Twente mosaic. Address unsupported local-view OSM features and incorrectly represented regional buildings. The first world-builder release should provide a usable foundation for independently developed games, rather than represent the end of geographic or rendering development.

The proposed coverage audit should examine what the actual source dataset contains, which feature/tag combinations survive ingestion and baking, which are represented in each view, and which are deliberately excluded. Rendering completeness is relative to explicit feature and presentation requirements; it does not require visualizing every tag identically at every scale. Both renderers should refer to consistent underlying geographic identity. Full-region baking, coverage verification and cross-shard continuity are eventual goals, not an instruction to run a bake now. Resolving systematic deficiencies before a full bake is a suggested way to avoid repeated expensive rebuilds, not an approved sequence.

### 17.2 Four independent system responsibilities

| System | Responsibility |
| --- | --- |
| Geographic data pipeline | Ingest, normalize, index and preserve OSM source information and provenance. |
| Semantic world model | Provide stable geographic identities, features, relationships, access information, coordinates and spatial queries independently of either renderer. |
| Navigation | Provide geographically valid routes and traversability queries, including dynamic restrictions, without requiring rendered geometry. |
| Rendering | Present local 3D and regional 2D geography, dynamic objects, picking and visual lifecycle management. |

The semantic world model supplies the common geographic foundation for navigation and rendering. These are sibling systems: neither should require the other at runtime. The game owns what happens in the world (agent behavior, task assignments, inventory, economy, authoritative changes and consequences). Shared geographic identifiers and coordinate contracts allow a game server and client to refer to the same places.

**Owner direction:** public APIs are necessary, but their precise surface is not yet understood. Develop the contracts around concrete consumer requirements rather than guessing a complete SDK in advance. Independent responsibilities do not yet imply separate repositories, separately deployed services, or a specific language or package layout.

### 17.3 One coherent navigation system

The owner favors a GPS-like navigation capability using the existing OSM data across the entire region. Do not equate long-distance travel with an abstract/offline simulation and short-distance travel with a separate observer-triggered system.

A proposed design is a unified navigation interface with complementary internal representations:

- **Network-based movement:** a province-wide routable network derived from roads, pedestrian paths, cycleways, service roads and other suitable OSM connectivity. Respect actual junctions, access permissions, directionality, grade separation, bridges, tunnels and movement-mode constraints rather than connecting all intersecting lines or treating all ways as usable by every agent.
- **Free-space movement:** routes through traversable areas such as parking lots, gardens and open terrain, around obstacles and to building access points where a mapped network alone is insufficient. This may be required anywhere along a journey, not only its final leg.
- **Connected journeys:** a vehicle journey followed by parking/unloading, disembarking and pedestrian travel to a specific building entrance should be representable as a coherent sequence. Choosing assignments, changing transport modes and completing deliveries belong to the game; navigation provides suitable routes and transition/access information.

Network routing and free-space pathfinding may use different algorithms or prepared datasets internally. The goal is interoperable navigation, not a requirement for one graph or algorithm. Movement mode, travel cost, access, endpoint reachability and explicit failure/uncertainty need consideration. Missing entrances, links or traversability information may require deliberate inference with provenance; a building centroid or an assumed straight line does not establish a valid route. Existing render-oriented infrastructure graphs are potential inputs or reusable machinery, not evidence that an authoritative pedestrian/vehicle network already exists.

### 17.4 Dynamic restrictions and headless operation

**Owner-confirmed requirements:** dynamic obstructions must be supported, and navigation must be usable headlessly without importing Three.js or requiring React, WebGL, a mounted renderer or loaded render tiles.

Separate immutable geographic connectivity from mutable traversal state. Examples include closing a road, blocking a bridge, barricading a building entrance and constructing a wall or temporary obstacle across otherwise traversable ground. A game can supply authoritative changes; navigation should account for those changes in affected network and free-space routes, allow stale routes to be detected and replanned, and restore appropriate connectivity when a restriction is removed. Ordinary gameplay obstructions should not require rebaking the source geography. Exact representation, update/invalidation mechanisms, synchronization and route costs remain undecided.

Headless route results and traversal decisions must not depend on camera position, presentation fidelity or client residency, consistent with the observer-independent simulation invariant in section 16.1. The existing viewer could eventually display route geometry, navigation connectivity and traversable surfaces as diagnostics, but such visualizations must be consumers of navigation data, not authoritative inputs.

### 17.5 Example delivery game as an independent consumer

The owner likes the idea of a small delivery game as a future integration example, particularly one in which delivery must reach an actual building rather than simply a nearby road. It is a candidate horizon goal, not an approved implementation or finalized game design.

An illustrative end-to-end operation:

1. Assign a worker a package and a specific destination building.
2. Calculate and follow a suitable vehicle route using the regional road network.
3. Introduce a road obstruction and verify that an affected journey can detect the restriction and find an alternative when one exists.
4. Identify a suitable parking or unloading location connected to a valid pedestrian route.
5. The worker leaves the vehicle and carries the package to the building's accessible entrance or designated delivery point.
6. Record delivery completion in the authoritative game state, whether or not a player is observing the operation. Both views can visualize authorized state when requested.

Additional candidates include several delivery workers, scheduled jobs and construction or temporary obstacles that affect both road and pedestrian legs. No interior simulation, vehicle physics fidelity, specific delivery mechanics or agent counts are selected.

The example should exercise actual geographic queries, multimodal navigation, endpoint access, route invalidation, dynamic objects, picking and both map representations through public contracts. A useful proposed development constraint is to let an independent implementing agent build the example without editing world-builder internals; missing capabilities become explicit feature requests. The example is a real consumer of the platform rather than a synthetic performance exercise, and it does not commit the eventual colony simulation to delivery-game mechanics.

### 17.6 Open decisions and scope

The owner has not settled a roadmap. The above requirements and promising concepts inform future planning, but no ordering of coverage audits, rendering improvements, full-region baking, semantic extraction, navigation, API work or example development is fixed. Repository/package boundaries, data formats, algorithms, compatibility/versioning policies, API details and quantitative release criteria remain open. No existing ticket status, current implementation claim, full-region bake or gameplay authorization changes as a result of recording this discussion.

---

## 18. Enduring Product Principle: Proportional Physical Representation (`2026-12-16`)

As the project evolves into an independently consumable World Builder grounded in real-world geography, geographic completeness and correctness are governed by an enduring product requirement that spans all future data, semantic, navigation, and rendering work (not merely a single ticket):

> **Every mapped, physically existing feature should have an appropriate representation in the world.**

### 18.1 Proportional representation

Appropriate representation does **not** require photorealistic meshes or bespoke 3D models for every feature. Representation should be proportional to:

- The information actually mapped in the source dataset,
- The physical characteristics and scale of the feature, and
- Computational and memory cost across live and baked pipelines.

### 18.2 Three-way ontological distinction

Pipelines, schemas, audits, and renderers must distinguish explicitly between:

1. **Physical objects, structures, and surfaces** (e.g., buildings, roads, railways, walls, fences, hedges, gates, bollards, shelters, platforms, crossings with physical markings, traffic signals, benches, water bodies, ground cover).
2. **Semantic properties of physical features** (e.g., speed limits, access rules, one-way flags, `give_way` / priority rules, lane usage, material metadata, entrance roles, opening permissions) — which qualify physical entities without necessarily implying standalone physical geometry.
3. **Abstract geographic entities and metadata** (e.g., administrative boundaries, transit routes and stop-area relations, `public_transport=stop_position` markers, addresses, notes, lifecycle/demolished records) — which carry identity and relational meaning without becoming physical obstacles in 3D space.

### 18.3 Mapped facts, uncertainty, and architectural independence

- **Mapped facts take precedence over inferred defaults:** explicit dimensions, materials, subtypes, vertical placement, and physical presence tags govern representation before fallback defaults are applied.
- **Explicit accounting for uncertainty and gaps:** when source data is incomplete, ambiguous, intentionally excluded, metadata-only, or unsupported, pipelines and coverage audits must record that disposition explicitly rather than silently dropping features or fabricating unsupported detail.
- **Independent authoritative world representation:** rendering must remain a consumer of geographic data, never the authoritative source of truth for semantic world representation, navigation, collision, or simulation.


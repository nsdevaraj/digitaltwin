const READ_WORK = 64;

// Transport only: the Player owns the guest-buffer extraction, the command
// ceilings, validation, simulation and status mutations; the host reads the
// guest memory reference, charges the fuel and forwards the raw range (CQ72).
export function worldEffectsImports(player, { chargeWorld, guestMemory }) {
  const charge = (world, write, bytes = 0) => {
    const work = write ? player.world3d_effects_command_work(world) : READ_WORK;
    chargeWorld(world, work + bytes * 64);
  };
  return {
    particle3dEmit(world, model, count) {
      world >>>= 0;
      charge(world, true);
      return player.particle3d_emit(world, model >>> 0, count >>> 0);
    },
    particle3dControl(world, model, operation) {
      world >>>= 0;
      charge(world, true);
      return player.particle3d_control(world, model >>> 0, operation >>> 0);
    },
    particle3dRead(world, model, field) {
      world >>>= 0;
      charge(world, false);
      return player.particle3d_read(world, model >>> 0, field >>> 0);
    },
    particle3dSample(world, model, index, field) {
      world >>>= 0;
      charge(world, false);
      return player.particle3d_sample(world, model >>> 0, index >>> 0, field >>> 0);
    },
    terrainCommand(world, model, ptr, len) {
      world >>>= 0;
      len >>>= 0;
      charge(world, true, Math.min(len, player.terrain_command_max_bytes()));
      return player.script_terrain_command(guestMemory("script_terrain_command"),
        world, model >>> 0, ptr >>> 0, len);
    },
    terrainRead(world, model, index, field) {
      world >>>= 0;
      charge(world, false);
      return player.terrain_read(world, model >>> 0, index >>> 0, field >>> 0);
    },
    world3dEffectsStatus(world) {
      world >>>= 0;
      charge(world, false);
      return player.world3d_effects_status(world);
    },
    volumeCommand(world, model, revision, ptr, len) {
      world >>>= 0;
      model >>>= 0;
      len >>>= 0;
      const max = player.volume_command_max_bytes();
      chargeWorld(world, player.volume_command_work(world, model) + Math.min(len, max) * 64);
      return player.script_volume_command(guestMemory("script_volume_command"),
        world, model, revision >>> 0, ptr >>> 0, len);
    },
    volumeRead(world, model, field) {
      world >>>= 0;
      chargeWorld(world, player.volume_read_work());
      return player.volume_read(world, model >>> 0, field >>> 0);
    },
  };
}

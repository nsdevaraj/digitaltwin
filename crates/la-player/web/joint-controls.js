const integer = value => Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff;

// Transport only: the Player validates the settings scalars, rounds them to
// f32 and builds the tuning record. The host charges the fuel and forwards the
// raw ABI arguments; the six-control tail crosses as one slice (CQ72).
export function jointControlImports(host, player) {
  const reject = () => player.joint_record(2);
  return {
    jointSetSettings(id, flags, speed, force, lower, upper, breakForce, breakTorque) {
      host._chargeNative(16_384);
      return player.joint_set_settings(id, flags,
        new Float64Array([speed, force, lower, upper, breakForce, breakTorque]));
    },
    jointSetSpring(id, length, stiffness, damping) {
      host._chargeNative(16_384);
      return player.joint_set_spring(id, length, stiffness, damping);
    },
    jointRepair(id) {
      host._chargeNative(16_384);
      if (!integer(id)) return reject();
      return player.joint_repair(id >>> 0);
    },
    jointRemove(id) {
      host._chargeNative(16_384);
      if (!integer(id)) return reject();
      return player.joint_remove(id >>> 0);
    },
  };
}

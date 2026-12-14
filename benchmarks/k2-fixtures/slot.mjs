// Deliberately faulty single-slot executor for controlled callbacks in the fixture.
export function createSlot() {
  let occupied = false;
  return {
    occupied: () => occupied,
    async run(job) {
      if (occupied) throw new Error('busy');
      occupied = true;
      const value = await job();
      occupied = false;
      return value;
    }
  };
}

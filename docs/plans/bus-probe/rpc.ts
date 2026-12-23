import { Rpc } from "@opencode/plugin/rpc"

export const Contract = Rpc.define({
  id: "bus-probe",
  methods: {
    /** The interface part calls it; the answer names the copy that answered. */
    hello: {
      input: { type: "object", properties: { label: { type: "string" } }, additionalProperties: false },
      output: {
        type: "object",
        properties: { dir: { type: "string" }, pid: { type: "number" } },
        additionalProperties: false,
      },
    },
  },
  events: {
    /** Sent by every copy of the server part by itself. */
    changed: {
      schema: {
        type: "object",
        properties: { n: { type: "number" } },
        additionalProperties: false,
      },
    },
  },
})

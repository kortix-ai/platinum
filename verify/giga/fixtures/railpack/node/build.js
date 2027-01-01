// The build variables as a build step sees them. The secret's length alone: it must never be in the image or the log.
const { FIXTURE_MODE = "", FIXTURE_SECRET = "" } = process.env;
require("fs").writeFileSync("built.txt", `mode=${FIXTURE_MODE} secret=${FIXTURE_SECRET.length}\n`);

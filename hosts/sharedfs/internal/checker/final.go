package checker

// FinalTree walks a volume on metad the way the checker's own run does
// (readdirplus + getchunks), for histories recorded by other tools (sfs swarm).
func FinalTree(addr, vol string) (map[string]string, error) {
	c := Dial(addr, vol, "final-walk", false, nil)
	defer c.Close()
	return walkFrom(c, 1)
}

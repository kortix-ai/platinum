package main

import (
	"fmt"
	"strings"
)

func buildFailureLogs(stage, logs string, err error) string {
	logs = strings.TrimRight(logs, "\n")
	if logs != "" {
		logs += "\n"
	}
	return fmt.Sprintf("%sERROR [%s]: %v\n", logs, stage, err)
}

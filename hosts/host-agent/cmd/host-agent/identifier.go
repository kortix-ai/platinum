package main

import "fmt"

// validateIdentifier accepts 1-128 ASCII letters, numbers, underscores or
// hyphens, never starting with a hyphen (so a value that reaches an argv can
// never be read as an option).
func validateIdentifier(label, value string) error {
	if len(value) == 0 || len(value) > 128 {
		return fmt.Errorf("%s must be 1-128 ASCII letters, numbers, underscores, or hyphens", label)
	}
	if value[0] == '-' {
		return fmt.Errorf("%s must not begin with a hyphen", label)
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return fmt.Errorf("%s must be 1-128 ASCII letters, numbers, underscores, or hyphens", label)
		}
	}
	return nil
}

package main

import (
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"unicode"
)

// These read the repository's own documents as GitHub draws them: a document and its Russian twin, X.md and X.ru.md, hold
// the same sections, links and pictures, and every link leads somewhere.

type (
	heading struct {
		level int
		slug  string
	}
	document struct {
		headings []heading
		links    []string
	}
)

var (
	mdHeading   = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*$`)
	htmlHeading = regexp.MustCompile(`<h([1-6])[^>]*>(.*?)</h[1-6]>`)
	htmlTag     = regexp.MustCompile(`<[^>]*>`)
	linkTarget  = regexp.MustCompile(`\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)`)
	codeSpan    = regexp.MustCompile("``.*?``|`[^`]*`")
	mdLink      = regexp.MustCompile(`\]\(\s*<?((?:[^()\s>]|\([^()\s]*\))+)`)
	mdReference = regexp.MustCompile(`^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)`)
	htmlLink    = regexp.MustCompile(`\b(?:href|src)="([^"]*)"`)
)

// slugOf is a heading's anchor, before the number a repeated one gets.
func slugOf(text string) string {
	text = htmlTag.ReplaceAllString(linkTarget.ReplaceAllString(text, "]"), "")
	return strings.Map(func(r rune) rune {
		switch {
		case r == ' ':
			return '-'
		case r == '-', r == '_', unicode.IsLetter(r), unicode.IsMark(r), unicode.IsNumber(r):
			return unicode.ToLower(r)
		}
		return -1
	}, text)
}

func parseDocument(text string) (d document) {
	seen := map[string]int{}
	add := func(level int, text string) {
		slug := slugOf(text)
		n := seen[slug]
		seen[slug]++
		if n > 0 {
			slug = fmt.Sprintf("%s-%d", slug, n)
		}
		d.headings = append(d.headings, heading{level, slug})
	}
	fence := ""
	for line := range strings.Lines(text) {
		line = strings.TrimRight(line, "\r\n")
		if mark := strings.TrimSpace(line); fence != "" {
			if strings.HasPrefix(mark, fence) && strings.Trim(mark, fence[:1]) == "" {
				fence = ""
			}
			continue
		} else if strings.HasPrefix(mark, "```") || strings.HasPrefix(mark, "~~~") {
			fence = mark[:len(mark)-len(strings.TrimLeft(mark, mark[:1]))]
			continue
		}
		if m := mdHeading.FindStringSubmatch(line); m != nil {
			add(len(m[1]), m[2])
		}
		for _, m := range htmlHeading.FindAllStringSubmatch(line, -1) {
			add(int(m[1][0]-'0'), m[2])
		}
		line = codeSpan.ReplaceAllString(line, "")
		for _, form := range []*regexp.Regexp{mdLink, mdReference, htmlLink} {
			for _, m := range form.FindAllStringSubmatch(line, -1) {
				d.links = append(d.links, m[1])
			}
		}
	}
	return d
}

// repoFiles names every file of the repository, new ones included. Git's list spells each as it is stored, where a Mac's
// disk would take a link in the wrong case.
func repoFiles(t *testing.T) (files []string) {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	cmd.Dir = repo
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git ls-files: %v", err)
	}
	for f := range strings.SplitSeq(strings.TrimRight(string(out), "\x00"), "\x00") {
		if _, err := os.Lstat(filepath.Join(repo, f)); err == nil {
			files = append(files, f)
		}
	}
	return files
}

func repoDocuments(t *testing.T, files []string) map[string]document {
	t.Helper()
	docs := map[string]document{}
	for _, f := range files {
		if path.Ext(f) == ".md" {
			docs[f] = parseDocument(string(file(t, repo, path.Dir(f), path.Base(f))))
		}
	}
	return docs
}

// twinOf names a document's Russian twin.
func twinOf(name string) string { return strings.TrimSuffix(name, ".md") + ".ru.md" }

// eachTwin runs f over every document that has a Russian twin.
func eachTwin(t *testing.T, docs map[string]document, f func(t *testing.T, name string, en, ru document)) {
	t.Helper()
	pairs := 0
	for name, en := range docs {
		if ru, ok := docs[twinOf(name)]; ok {
			pairs++
			t.Run(name, func(t *testing.T) { f(t, name, en, ru) })
		}
	}
	if pairs == 0 {
		t.Fatal("no document has a Russian twin")
	}
}

// localLink is the repository file a document's link names, "" for one that leaves the repository, and its anchor.
func localLink(from, link string) (target, fragment string, err error) {
	u, err := url.Parse(link)
	if err != nil {
		return "", "", err
	}
	if u.Scheme != "" || u.Host != "" {
		return "", "", nil
	}
	if u.Path == "" {
		return from, u.Fragment, nil
	}
	if strings.HasPrefix(u.Path, "/") {
		return strings.TrimPrefix(path.Clean(u.Path), "/"), u.Fragment, nil
	}
	return path.Join(path.Dir(from), u.Path), u.Fragment, nil
}

func TestDocsReadAsGitHubDrawsThem(t *testing.T) {
	d := parseDocument("# Update\n## `sidegate` & [CLI](docs/a_(b).md): «Сеть»\n### Update\n```sh\n# not one [x](no.md)\n```\n" +
		"<h4>Fail_over</h4>\n[`x`](a.md#b \"title\") `[y](no.md)` ![z](<c.png>) <img src=\"d.png\">\n[ref]: e.md\n")
	if want := []heading{{1, "update"}, {2, "sidegate--cli-сеть"}, {3, "update-1"}, {4, "fail_over"}}; !slices.Equal(d.headings, want) {
		t.Errorf("headings: got %v, want %v", d.headings, want)
	}
	if want := []string{"docs/a_(b).md", "a.md#b", "c.png", "d.png", "e.md"}; !slices.Equal(d.links, want) {
		t.Errorf("links: got %q, want %q", d.links, want)
	}
}

func TestDocsTwinsHoldTheSameSections(t *testing.T) {
	eachTwin(t, repoDocuments(t, repoFiles(t)), func(t *testing.T, name string, en, ru document) {
		for i := range max(len(en.headings), len(ru.headings)) {
			switch {
			case i >= len(en.headings):
				t.Fatalf("%s has %d headings and its Russian twin %d: #%s is the first past the end", name, len(en.headings), len(ru.headings), ru.headings[i].slug)
			case i >= len(ru.headings):
				t.Fatalf("%s has %d headings and its Russian twin %d: #%s is the first past the end", name, len(en.headings), len(ru.headings), en.headings[i].slug)
			case en.headings[i].level != ru.headings[i].level:
				t.Fatalf("heading %d of %s is level %d (#%s), and its Russian twin's level %d (#%s)", i+1, name, en.headings[i].level, en.headings[i].slug, ru.headings[i].level, ru.headings[i].slug)
			}
		}
	})
}

func TestDocsLinksLeadSomewhere(t *testing.T) {
	files := repoFiles(t)
	there := map[string]bool{".": true}
	for _, f := range files {
		for ; !there[f]; f = path.Dir(f) {
			there[f] = true
		}
	}
	docs := repoDocuments(t, files)
	for name, d := range docs {
		for _, link := range d.links {
			target, fragment, err := localLink(name, link)
			switch {
			case err != nil:
				t.Errorf("%s links to %q: %v", name, link, err)
			case target == "":
			case !there[target]:
				t.Errorf("%s links to %q, and the repository has no %s", name, link, target)
			case fragment != "" && path.Ext(target) == ".md" && !slices.ContainsFunc(docs[target].headings, func(h heading) bool { return h.slug == fragment }):
				t.Errorf("%s links to %q, and %s has no such heading", name, link, target)
			}
		}
	}
}

// Twins link to the same places, each to its own language's document, a heading being the same one by its place.
func TestDocsTwinsLinkToTheSamePlaces(t *testing.T) {
	docs := repoDocuments(t, repoFiles(t))
	places := func(t *testing.T, name string, d document) (all []string) {
		for _, link := range d.links {
			target, fragment, err := localLink(name, link)
			/* A badge's colours say which language is open. */
			if err != nil || path.Dir(target) == shotsDir || strings.HasPrefix(link, "https://img.shields.io/") {
				continue
			}
			place := link
			if target != "" {
				place = target
				if english, russian := strings.CutSuffix(target, ".ru.md"); russian {
					place = english + ".md"
				}
				if fragment != "" {
					place += fmt.Sprintf("#%d", 1+slices.IndexFunc(docs[target].headings, func(h heading) bool { return h.slug == fragment }))
				}
			}
			all = append(all, place)
		}
		slices.Sort(all)
		return all
	}
	eachTwin(t, docs, func(t *testing.T, name string, en, ru document) {
		inEnglish, inRussian := places(t, name, en), places(t, twinOf(name), ru)
		if !slices.Equal(inEnglish, inRussian) {
			t.Errorf("%s and its Russian twin link to different places, #n being a document's nth heading:\n%s\n%s", name, strings.Join(inEnglish, " "), strings.Join(inRussian, " "))
		}
	})
}

const shotsDir = "docs/img"

// shotsOf names the pictures of docs/img a document shows, in order.
func shotsOf(name string, d document) (shots []string) {
	for _, link := range d.links {
		if target, _, err := localLink(name, link); err == nil && path.Dir(target) == shotsDir {
			shots = append(shots, path.Base(target))
		}
	}
	return shots
}

// A picture is NAME-ru.png in Russian, and NAME-en.png or NAME.png in English.
func TestDocsTwinsShowTheSamePicturesInTheirOwnLanguage(t *testing.T) {
	eachTwin(t, repoDocuments(t, repoFiles(t)), func(t *testing.T, name string, en, ru document) {
		slots := func(shots []string, russian bool) (slots []string) {
			for _, shot := range shots {
				base := strings.TrimSuffix(shot, path.Ext(shot))
				if strings.HasSuffix(base, "-ru") != russian {
					t.Errorf("%s shows %s, which is in the other language", map[bool]string{false: name, true: twinOf(name)}[russian], shot)
				}
				slots = append(slots, strings.TrimSuffix(strings.TrimSuffix(base, "-ru"), "-en"))
			}
			return slots
		}
		inEnglish, inRussian := slots(shotsOf(name, en), false), slots(shotsOf(twinOf(name), ru), true)
		if !slices.Equal(inEnglish, inRussian) {
			t.Errorf("%s shows %q, and its Russian twin %q", name, inEnglish, inRussian)
		}
	})
}

func TestDocsShowEveryPicture(t *testing.T) {
	files := repoFiles(t)
	shown := map[string]bool{}
	for name, d := range repoDocuments(t, files) {
		for _, shot := range shotsOf(name, d) {
			shown[shot] = true
		}
	}
	for _, f := range files {
		if path.Dir(f) == shotsDir && !shown[path.Base(f)] {
			t.Errorf("no document shows %s", f)
		}
	}
}

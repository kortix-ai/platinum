#!/bin/sh
# shellcheck disable=SC2088  # a ~ in a message is for reading, not expanding
# ptxp installer (private: only for a key of an org with PTXP, PLATINUM_API_KEY):
#   curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" https://www.platinum.dev/ptxp/install.sh | sh
#
# Downloads the release archive for this computer, checks it against the
# release's SHA256SUMS, and installs ptxp to ~/.local/bin/ptxp. Served
# verbatim by apps/web (app/ptxp/install.sh/route.ts); the release layout it
# reads is ptxp/DESIGN.md "Releases". POSIX sh: it runs under dash, bash,
# zsh's sh and busybox.
#
#   sh install.sh [--version X.Y.Z] [--force] [--uninstall]
#   curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh -s -- --version 0.1.0
#
# Environment:
#   PTXP_VERSION         the version to install (default: the latest release)
#   PTXP_DOWNLOAD_BASE   where releases live: <base>/ptxp-v<version>/<asset>
#                        (default: https://www.platinum.dev/ptxp/releases). A base
#                        names its latest release in <base>/latest; the GitHub
#                        base is looked up in the releases listing. When the
#                        default base cannot serve a release (no key, or a
#                        deployment without its GitHub token answers 503), a
#                        signed-in `gh` downloads it from GitHub instead.
#   PTXP_RELEASES_API    a GitHub releases listing to find the latest in
#   PTXP_GH              the gh binary for that fallback (default: gh)
#   PTXP_INSTALL_DIR     default ~/.local/bin
#   PLATINUM_API_KEY     your Platinum key: platinum.dev serves releases only
#                        to signed-in users of orgs with PTXP
#   NO_COLOR, PTXP_NO_ANIM, CI, TERM=dumb   plain output (DESIGN.md "Plain mode")
#
# Output goes to stderr. On a terminal one renderer owns it: an awk loop that
# draws the PTXP field (DESIGN.md "The brand", the same pure function of frame
# and width as ptxp-ui's brand::field), the title, finished steps and the
# active step's spinner and download bar, rewriting only rows that changed
# every 120 ms. The install itself only writes state files the renderer reads.
# Anything else gets the same lines with no animation or carriage returns.
#
# The whole script is functions until the last line, so a download cut short
# by the pipe runs nothing.

set -u

PTXP_REPO="kortix-ai/platinum"
PTXP_GITHUB_BASE="https://github.com/$PTXP_REPO/releases/download"
# Where releases are served by default: platinum.dev (apps/web
# app/ptxp/releases), with `latest` naming the newest. The www host: the apex
# redirects there, and curl drops the Authorization header on a redirect to
# another host, so an apex base answers every keyed request with the 404 of a
# signed-out caller. GitHub is an override (PTXP_DOWNLOAD_BASE=$PTXP_GITHUB_BASE)
# and, through a signed-in gh, the fallback: the repository is private.
PTXP_DEFAULT_BASE="https://www.platinum.dev/ptxp/releases"

# The band's frames, from ptxp-ui brand::installer_frames (a test keeps them equal).
# >>> ptxp brand frames >>>
ptxp_frames='I a 82;82;91 239 0
I b 170;174;186 249 0
I c 64;64;72 238 0
I d 112;114;126 243 0
I e 110;190;255 75 0
I f 56;56;64 237 0
I g 58;104;142 24 0
I h 206;232;255 189 1
I i 238;240;245 255 1
I j 212;215;224 253 1
I k 184;188;199 250 1
I l 158;162;175 247 1
I m 255;255;255 231 1
I n 250;251;255 231 1
F                                     .                       o        .	....................................a.......................b........a
F    .......  ........  ...  ...  .......                      ...oo   o     ooo	...ccccccc..cccccccc..ccc..ccc..ccccccc......................dddeb...b.....bbe
F    .......     ..       ....    .......               oo.  ...ooooo. .oo.oo..	...ccccccc.....cc.......cccc....ccccccc...............bed..dddeebbed.abedbbdd
F    ..          ..       ....    ..             oo   o.o.o...oooooo.oooo..ooooo.	...cc..........cc.......cccc....cc.............be...bdbdbdddbbbbbbdbbebdabbbbed
F    ..          ..     ...  ...  ..          o oooo  .ooooo.. ..oooooooo.ooo  o	...cc..........cc.....ccc..ccc..cc..........b.eebb..dbbbbbdd.ddbbebbbbedbbe..e
F --- ---   ..                                 ooo.o   o....oo   o     . .	fff.fff...aa.................................bbbdb...bddddeb...e.....d.a
F                                     .                       o        .	....................................a.......................e........a
F    .......  ........  ...  ...  .......                      ....o   o.    oo	...ccccccc..cccccccc..ccc..ccc..ccccccc......................dgdde...eg....eb
F    .......     ..       ....    .......             o oo.  ..oooo.....o .oo..	...ccccccc.....cc.......cccc....ccccccc.............e.eed..ddeeebgddggb.dbbdd
F    ..          ..       ....    ..          o  .  ooo.o.o.o.oooooooo..o..oooo..	...cc..........cc.......cccc....cc..........e..g..eeedbdbdegbbbbbbebgdbdabebbad
F    ..          ..     ...  ...  ..     o  oo.o.ooo  .oooooo....oooo.oo..ooo	...cc..........cc.....ccc..ccc..cc.....e..eegegebb..dbbbbbeggddbbebgbbddbee
F --- --- ---.--- -                            ooo.o   o.....o         . .	fff.fff.fffafff.f............................eeede...bgdddde.........d.a
F                                     .                 o  . .         .	....................................a.................e..g.g.........a
F    .......  ........  ...  ...  ..."...  o        oo         .....          o	...ccccccc..cccccccc..ccc..ccc..ccchccc..e........ee.........dddda..........b
F    .......     ..       ....    #...,."o  o oo o...  .o .  ....ooo.. .o .oo..	...ccccccc.....cc.......cccc....hccchche..e.ee.eggg..ge.g..gddgbbbdd.ge.deedd
F    ..          ..       ....   o#.  oo  .  .  .o.    .o.o.o.oooooo.o..o..oooo..	...cc..........cc.......cccc...ehc..ee..g..g..gbg....dbdbgedbbeebbdbdgbdabbbbad
F    ..          ..     ...  ...  .#ooo o  o ooo..ooo .oo.oo..o..ooooooo..o.o	...cc..........cc.....ccc..ccc..cheee.e..e.eeeggbee.debgbbddeddbeebbbbggbae
F -- --- ---.--- --- --- ---                o. ooo.o   o......         . .	ff.fff.fffafff.fff.fff.fff................eg.ebede...bddgddd.........d.a
F                                     .                                .	....................................a................................a
F    .......  ........  .o. o...  #.""".o  o..    .           ......          o	...ccccccc..cccccccc..cec.eccc..hchihce..egg....g...........ddddda..........e
F    .......     ..       .#."o  o#o..,," o.   o     o     oo...oooo...    oooo..	...ccccccc.....cc.......chche..ejeccjhj.eg...e.....e.....eeaddbbbedgg....ebbbdd
F    ..          ..       ,##.  o ##      .oo..o o    .o.ooo...o.o.o..ooo. ooo..	...cc..........cc.......hhhc..e.kh......geegge.e....aegbebgagbdbdbdgbbbd.ebbdd
F    ..          ..     .#"  "#o  ## o.o o    o .oo.   o..ooo. ..o..o.ooo o.	...cc..........cc.....chh..hhe..hl.ege.e....e.geeg...eggebbd.dgeadedebb.ea
F -- --- ---.--- --- --- --- --- ---         .o..o.o   o...o..       ..  .	ff.fff.fffafff.fff.fff.fff.fff.fff.........geadbgb...bdddbdd.......aa..a
F                                     .                                 .	....................................a.................................a
F    .......  .."#."".  .., o,#"  ##"""",  .                 o.....      .	...ccccccc..cchhchhc..cch.ehhh..ihiiihh..g.................eddddd......g
F    .......     o#      o"#."    ##,,,,"     .o . o      o. ...ooo....    .ooo..	...ccccccc.....eh......ehjcj....jhhhjjj.....ge.g.e......ed.adgbbbdddg....dbbbdd
F    ..       o  #.    ..o,##o    ##o   o  .o     .   ...ooo...o.o.o...oo. .oo..	...cc.......e..hc....ggekkke....kke...e..ge.....g...gadebedadbdbgbddgbbd.dbbdd
F    ..          ..     .#" o"#.. ##.o   .o.    ....   o..ooo. .......oo.	...cc..........cc.....cll.ellcg.llge...geg....dddg...egdbbbd.ggdagddebd
F - --- --- --- --- --- --- --- --- --- --- -   ...o.  o...o..   .   ..	f.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.f...dddba..bdadbdd...a...aa
F                                     .                                 .	....................................a.................................a
F    .."...,  .."##"""o "#,o ,#"  ##"""",     .               .....	...cchccch..cciihiihe.hhie.iii..iiiiiii.....g...............ddddd
F    ..,.,."     ##       "##" .  ##,,,,"  .               . ...oo....     .ooo..	...cchchch.....hj.......jjhj.g..jjjjjjj..g...............d.addbbdddd.....debbdd
F    #.          #.o  oo  ,##,.   ## o   .       .    o..oo....o.o.o..ooo  .oo...	...hc..........kce..ee..kkkhg...kk.e...g.......g....eadbbddadbdbdeddbbe..dbbddd
F    #.          #.     ,#" ."#,  ##       .    .....  .o.ooo. . .....oo.	...hc..........hc.....hll.gllh..ll.......g....ddddd..dbdbbbd.d.dgdddbbd
F - --- --- --- --- --- --- --- --- --- --- --- ---o-- o.....    .   ..	f.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffeff.edaddd....a...aa
F                                     .                                 .	....................................a.................................a
F    .."..",  """##"""  "#,  ,#"  ##"""",                      .	...ccicchi..hhiiiiii..iii..iii..iiiiiii......................d
F    .#,.,."   o ##     o "##"    ##,,,,"  o                ...oo...       ..oo..	...chjcjcj...e.jj.....e.jjjj....jjjjjjj..e................dddbbgad.......ddbbdd
F    ##          ##      .,##,  o ##                    ..... ..o.. o.....  ooo..	...kh..........kh......gkkkk..e.kk....................ddgdd.gdbdd.bddddd..bbbdd
F    ##          ##     ,#"  "#,  ##        .   .....  .ooooo. ..  ...oo..	...lh..........lh.....lll..lll..ll........g...gddaa..dbbbbbd.aa..dddbbdd
F  --- --- --- --- --- --- --- --- --- --- --- ---o--- ---.---   .  .  .	.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfff.fffdfff...a..a..d
F                                     .                                 .	....................................a.................................a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                      .	...hhihhii..iiiiiiii..iii..iii..iiiiiii......................d
F    ##,,,,"     ##       "##"    ##,,,,"                   ...ooo..       ..oo..	...hjjhjhj.....jj.......jjjj....jjjjjjj...................dddbbbad.......ddbbdd
F    ##          ##       ,##,    ##                    .... ...o.. .....   .oo..	...kk..........kk.......kkkk....kk....................dddd.dddbdd.ddddd...dbbdd
F    ##          ##     ,#"  "#,  ##             ....  ...ooo  ..  ...o...	...ll..........ll.....lll..lll..ll.............ddaa..dddbbb..aa..dddbddd
F  --- --- --- --- --- --- --- --- --- --- --- ---o--- ---.--- --- --- -	.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfff.fffdfff.fff.fff.f
F  .	.a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                      .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii......................d
F    ##,,,,"     ##       "##"    ##,,,,"                   ...oo...        .oo..	...jjjjjjj.....jj.......jjjj....jjjjjjj...................dddbbdad........dbbdd
F    ##          ##       ,##,    ##                    .... ...o.. .....   .oo..	...kk..........kk.......kkkk....kk....................dddd.dddbdd.ddddd...dbbdd
F    ##          ##     ,#"  "#,  ##             ....  ....oo  ..  ...o...	...ll..........ll.....lll..lll..ll.............ddaa..ddddbb..aa..dddbddd
F --- --- --- --- --- --- --- --- --- --- --- ---.--- ---.---.--- --- --- --- ---	fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fffafffdfff.fff.fff.fff.fff
F  .	.a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     .  .           ..	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.....................d..d...........da
F    ##,,,,"     ##       "##"    ##,,,,"                   ...oo..        ...o.	...jjjjjjj.....jj.......jjjj....jjjjjjj...................dadbbdd........addbd
F    ##          ##       ,##,    ##       o           ........oo........  . o..	...kk..........kk.......kkkk....kk.......e...........daddddddbbdddddddd..d.bda
F    ##          ##     ,#"  "#,  ##             .. .  ..o.o.. .. ...o....	...ll..........ll.....lll..lll..ll.............ad.a..ddbdeda.dd.dddbdddd
F --- --- ---===- --- --- --- --- --- --- --- ---.--- ---.--- --- ---.--- --- ---	fff.fff.fffeeef.fff.fff.fff.fff.fff.fff.fff.fffdfff.fffafff.fff.fffdfff.fff.fff
F  .	.a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     .  .           ..	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.....................d..d...........da
F    ##,,,,"     ##       "##"    ##,,,,"                   ...oo..        ...o.	...jjjjjjj.....jj.......jjjj....jjjjjjj...................dadbbdd........addbd
F    ##          ##       ,##,    ##      o.           ........oo........  . o..	...kk..........kk.......kkkk....kk......eg...........daddddddbbdddddddd..d.bda
F    ##          ##     ,#"  "#,  ##             .. .  ..o.o.. .. ...o....	...ll..........ll.....lll..lll..ll.............ad.a..ddbdeda.dd.dddbdddd
F -- --- --- ---===- --- --- --- --- --- --- --- ---.---.---.--- --- --- --- ---	ff.fff.fff.fffeeef.fff.fff.fff.fff.fff.fff.fff.fffafffdfffdfff.fff.fff.fff.fff
F  .	.a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     .  .           ..	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.....................d..d...........da
F    ##,,,,"     ##       "##"    ##,,,,"                   ...o...        . .o..	...jjjjjjj.....jj.......jjjj....jjjjjjj...................dadbddd........a.dbdd
F    ##          ##       ,##,    ##      o            ..... ..oo........  . o..	...kk..........kk.......kkkk....kk......e............daddd.ddbbdddddddd..d.bda
F    ##          ##     ,#"  "#,  ##             .. .  ..o.o.. .. ...o....	...ll..........ll.....lll..lll..ll.............ad.a..ddbdeda.dd.dddbdddd
F -- --- --- --- --===-- --- --- --- --- --- --- ---.---.---.--- --- --- --- ---	ff.fff.fff.fff.ffeeeff.fff.fff.fff.fff.fff.fff.fffafffdfffdfff.fff.fff.fff.fff
F                                               .	..............................................a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                       ..         .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.......................dd.........a
F    ##,,,,"     ##       "##"    ##,,,,"                   ...o...          ..o.	...jjjjjjj.....jj.......jjjj....jjjjjjj...................addbddd..........ddbd
F .  ##          ##       ,##,    ##                .  ........oo........   .....	a..kk..........kk.......kkkk....kk................a..ddddddddbbdddddddd...dddad
F    ##          ##     ,#"  "#,  ##            ....   ..ooo..    ..o.o...  .	...ll..........ll.....lll..lll..ll............aaad...ddbebdd....adbdbdda..a
F - --- --- --- --- --===-- --- --- --- --- --- ---o--- ---.--- ---.---.--- --- -	f.fff.fff.fff.fff.ffeeeff.fff.fff.fff.fff.fff.fffbfff.fffafff.fffdfffdfff.fff.f
F                                               .	..............................................a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                       .          .	...mmnniii..iiiiiiii..iii..iii..iiiiiii.......................d..........a
F    ##,,,,"     ##       "##"    ##,,,,"                  ....o...          ..o.	...nnjjjjj.....jj.......jjjj....jjjjjjj..................daddbddd..........ddbd
F .  ##          ##       ,##,    ##                .  ........oo........   . ...	a..kk..........kk.......kkkk....kk................a..ddddddddbbdddddddd...d.dad
F    ##          ##     ,#"  "#,  ##            ....   ..o.o..    ..o.o...  .	...ll..........ll.....lll..lll..ll............aaad...ddedbdd....adbdbdda..a
F - --- --- --- --- --- -===--- --- --- --- --- ---o--- ---.--- ---.---.--- --- -	f.fff.fff.fff.fff.fff.feeefff.fff.fff.fff.fff.fffbfff.fffafff.fffdfffdfff.fff.f
F                                               .	..............................................a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                       .          .	...innmmmn..iiiiiiii..iii..iii..iiiiiii.......................d..........a
F    ##,,,,"     ##       "##"    ##,,,,"                  ....o..           ..o.	...nmmmnnj.....jj.......jjjj....jjjjjjj..................daddbdd...........ddbd
F .  ##          ##       ,##,    ##                .  ........oo........     ...	a..mm..........kk.......kkkk....kk................a..ddddddddbbdddddddd.....dad
F    ##          ##     ,#"  "#,  ##            ....  .o.o.o..    ..o.o...  .	...nn..........ll.....lll..lll..ll............aaad..aegbdbdd....adbdbdda..a
F  --- --- --- --- --- --- -===--- --- --- --- ---o--- ---.--- --- --- --- --- --	.fff.fff.fff.fff.fff.fff.feeefff.fff.fff.fff.fffbfff.fffafff.fff.fff.fff.fff.ff
F                                               .	..............................................a
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     ...          .  ..	...iiiiinn..mnniiiii..iii..iii..iiiiiii.....................add..........a..ad
F    ##,,,,"     ##       "##"    ##,,,,"                   .o.o...   .     .....	...jjjnnmm.....jj.......jjjj....jjjjjjj...................dbdbddd...d.....adddd
F .  ##          ##       ,##,    ##                .   ..o....... ..o...    ....	a..kn..........kk.......kkkk....kk................a...ddbdddddaa.ddbdda....addd
F    ##          ##     ,#"  "#,  ##            . . . o.o..o   .   .oooo..  .	...nm..........ll.....lll..lll..ll............a.a.d.egbddb...d...abbbbad..a
F  --- --- --- --- --- --- --- === --- --- --- ---.--- ---.--- --- ---.--- --- --	.fff.fff.fff.fff.fff.fff.fff.eee.fff.fff.fff.fffdfff.fffafff.fff.fffdfff.fff.ff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ....             ..	...iiiiiii..nnmmmnni..iii..iii..iiiiiii....................aadd.............ad
F    ##,,,,"     ##       "##"    ##,,,,"                   .o.o...   .      ....	...jjjjjjj.....nn.......jjjj....jjjjjjj...................dbdbddd...d......dddd
F    ##          ##       ,##,    ##                    .......... ..o...    ....	...kk..........kk.......kkkk....kk....................ddddddddaa.ddbdda....addd
F    ##          ##     ,#"  "#,  ##              . o...o... ...   .oooo..	...ll..........ll.....lll..lll..ll..............a.egdabddd.dad...abbbbdd
F --- --- --- --- --- --- --- --- === ---.--- ---.---.--- --- --- ---.--- --- ---	fff.fff.fff.fff.fff.fff.fff.fff.eee.fffafff.fffdfffdfff.fff.fff.fffdfff.fff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ....             ..	...iiiiiii..iiiinnmm..nii..iii..iiiiiii....................aadd.............ad
F    ##,,,,"     ##       "##"    ##,,,,"                   .o.o...   .      ....	...jjjjjjj.....nm.......jjjj....jjjjjjj...................dbdbddd...d......dddd
F    ##          ##       ,##,    ##                   ........... ..o...    ....	...kk..........mm.......kkkk....kk...................dddddddddaa.ddbdda....addd
F    ##          ##     ,#"  "#,  ##              .o. ..o... ...   .oooo..	...ll..........nn.....lll..lll..ll..............aeg.ddbddd.dad...abbbbdd
F --- --- --- --- --- --- --- --- ---===-.--- ---.---.--- --- --- ---.--- --- ---	fff.fff.fff.fff.fff.fff.fff.fff.fffeeefafff.fffdfffdfff.fff.fff.fffdfff.fff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..                ..	...iiiiiii..iiiiiiii..mmm..iii..iiiiiii....................aa................ad
F    ##,,,,"     ##       "##"    ##,,,,"                  .......    .      ...o	...jjjjjjj.....jj.......njjj....jjjjjjj..................dddddad....d......dddb
F    ##          ##       ,##,    ##                  ....o .ooo..  ......   ....	...kk..........kn.......kkkk....kk..................ddddb.dbbbdd..dddddd...dddd
F    ##          ##     ,#"  "#,  ##             o... ...oo. ...    ..o...	...ll..........nm.....lll..lll..ll.............egdd.dddbbd.ddd....ddbddd
F -- --- --- --- --- --- --- --- --- ---===- --- ---.--- --- --- ---.--- --- ---	ff.fff.fff.fff.fff.fff.fff.fff.fff.fffeeef.fff.fffdfff.fff.fff.fffdfff.fff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..                ..	...iiiiiii..iiiiiiii..iin..mmn..iiiiiii....................aa................ad
F    ##,,,,"     ##       "##"    ##,,,,"              .   .......    .      ...o	...jjjjjjj.....jj.......mmmn....jjjjjjj..............d...dddddad....d......dddb
F    ##          ##       ,##,    ##                  ....o .ooo..  ......   ....	...kk..........kk.......mnnk....kk..................ddddb.dbbbdd..dddddd...dddd
F    ##          ##     ,#"  "#,  ##            o ... ...oo. ...    ..o...	...ll..........ll.....mnn..lll..ll............e.ddd.dddbbd.ddd....ddbddd
F -- --- --- --- --- --- --- --- --- --- --===-- ---.--- --- --- ---.--- --- ---	ff.fff.fff.fff.fff.fff.fff.fff.fff.fff.ffeeeff.fffdfff.fff.fff.fffdfff.fff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..                 .	...iiiiiii..iiiiiiii..iii..inn..mnniiii....................aa.................d
F    ##,,,,"     ##       "##"    ##,,,,"    .         .   .......    .      ...o	...jjjjjjj.....jj.......jjnn....njjjjjj....a.........d...dddddad....d......dddb
F    ##          ##       ,##,    ##               . ...... .ooo..  ......     .	...kk..........kk.......nnmm....kk...............a.addddd.dbbbdd..dddddd.....d
F    ##          ##     ,#"  "#,  ##         .o.  ... ...oo.....    ..o...	...ll..........ll.....nnm..nnl..ll.........aeg..ddd.dddbbddddd....ddbddd
F -.--- --- --- --- --- --- --- --- --- --- --===--o--- --- --- --- ---.--- --- -	fafff.fff.fff.fff.fff.fff.fff.fff.fff.fff.ffeeeffbfff.fff.fff.fff.fffdfff.fff.f
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..               . .	...iiiiiii..iiiiiiii..iii..iii..nnmmmnn....................dd...............d.d
F    ##,,,,"     ##       "##"    ##,,,,"    .          . ...o...             ..o	...jjjjjjj.....jj.......jjjj....mmmnnjj....a..........d.dddbddd.............ddb
F    ##          ##       ,##,    ##               . ..o.o....o...  ......    ...	...kk..........kk.......kkkk....mn...............a.aabdbdaddbdda..dddddd....ada
F    ##          ##     ,#"  "#,  ##         o    ..  ...o.. .. . . ..o.o.	...ll..........ll.....lll..nmm..nl.........e....aa..dddbda.aa.d.d.ddbdbd
F -.--- --- --- --- --- --- --- --- --- --- ---.-===---.--- --- --- ---.--- --- -	fafff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffafeeefffdfff.fff.fff.fffdfff.fff.f
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..               . .	...iiiiiii..iiiiiiii..iii..iii..iiiinnm....................dd...............d.d
F    ##,,,,"     ##       "##"    ##,,,,"    .          . ...o...             ..o	...jjjjjjj.....jj.......jjjj....jjnnmmm....a..........d.dddbddd.............adb
F    ##          ##       ,##,    ##               . ..o.o....o...  ......     ..	...kk..........kk.......kkkk....nn...............a.aabdbdaddbdda..dddddd.....da
F    ##          ##     ,#"  "#,  ##        o.    ..  ...o. ... . . ..o.o.	...ll..........ll.....lll..lll..mm........ea....aa..dddbd.daa.d.d.ddbdbd
F  --- ---.--- --- --- --- --- --- --- --- --- ---o-===--- --- --- ---.--- --- --	.fff.fffafff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfeeefff.fff.fff.fffdfff.fff.ff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                    ..                 .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii....................dd.................d
F    ##,,,,"     ##       "##"    ##,,,,"    .         .. ...o...             ..o	...jjjjjjj.....jj.......jjjj....jjjjjjn....a.........ad.dddbddd.............adb
F    ##          ##       ,##,    ##               . ..o.o....o...  ......     ..	...kk..........kk.......kkkk....kk...............a.dabdbdaddbdda..dddddd.....da
F    ##          ##     ,#"  "#,  ##       o .    ..  ...o  ... . . ..ooo.	...ll..........ll.....lll..lll..ll.......e.a....aa..dddb..daa.d.d.ddbbbd
F  --- ---.--- --- --- --- --- --- --- --- --- ---o--- === --- --- ---.--- --- --	.fff.fffafff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfff.eee.fff.fff.fffdfff.fff.ff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",            .         .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii............a.........d................a
F    ##,,,,"     ##       "##"    ##,,,,"              .. ......             ...o	...jjjjjjj.....jj.......jjjj....jjjjjjj..............da.addddd.............dadb
F    ##          ##       ,##,    ##                 ...o.............o....   ...	...kk..........kk.......kkkk....kk.................dddbddddddddaddadbddad...daa
F    ##          ##     ,#"  "#,  ##      o       ..  ..........   ..ooo...	...ll..........ll.....lll..lll..ll......e.......dd..dddddaddda...dabbbddd
F --- --- --- --- --- --- --- --- --- --- --- ---.---.--- === --- ---.---.--- ---	fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfffdfff.eee.fff.fffdfffdfff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",            .         .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii............a.........d................a
F    ##,,,,"     ##       "##"    ##,,,,"              .. ......              ..o	...jjjjjjj.....jj.......jjjj....jjjjjjj..............da.addddd..............adb
F    ##          ##       ,##,    ##                 ...o.............o....    ..	...kk..........kk.......kkkk....kk.................dddbddddddddaddadbddad....aa
F    ##          ##     ,#"  "#,  ##              ..  ..........   ..ooo.o.	...ll..........ll.....lll..lll..ll..............dd..dddddaddda...dabbbdbd
F --- --- --- --- --- --- --- --- --- --- --- ---.---.--- ---===- ---.---.--- ---	fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfffdfff.fffeeef.fffdfffdfff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",            .         .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii............a.........d................a
F    ##,,,,"     ##       "##"    ##,,,,"              .. ......              ...	...jjjjjjj.....jj.......jjjj....jjjjjjj..............da.addddd..............add
F    ##          ##       ,##,    ##                 ...o.......... ..o....    ..	...kk..........kk.......kkkk....kk.................dddbddddddddad.adbddad....aa
F    ##          ##     ,#"  "#,  ##              .. ...........   ...oo.o.	...ll..........ll.....lll..lll..ll..............dd.ddddddaddda...dadbbdbd
F -- --- --- --- --- --- --- --- --- --- --- --- ---.--- --- ---===-.---.--- ---	ff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fffeeefdfffdfff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",            .        .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii............a........a................d
F    ##,,,,"     ##       "##"    ##,,,,"                 ....o.       ..      .o	...jjjjjjj.....jj.......jjjj....jjjjjjj.................ddddbd.......dd......db
F    ##          ##       ,##,    ##                ...oo...ooo..   .......	...kk..........kk.......kkkk....kk................dddbbdadbbbdd...dadddad
F    ##          ##     ,#"  "#,  ##              .  ..... ......   ..ooo..	...ll..........ll.....lll..lll..ll..............d..daddd.aaaddd...ddbbbdd
F -- --- --- --- --- --- --- --- --- --- --- --- ---.--- --- --- --===--.--- ---	ff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fff.ffeeeffdfff.fff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.....................a................d
F    ##,,,,"     ##       "##"    ##,,,,"               . ....o.     . ..      .o	...jjjjjjj.....jj.......jjjj....jjjjjjj...............a.ddddbd.....a.dd......db
F    ##          ##       ,##,    ##                ...oo...ooo..   .......	...kk..........kk.......kkkk....kk................dddbbdadbbbdd...dadddad
F    ##          ##     ,#"  "#,  ##            . . ...... ......   ..ooo..	...ll..........ll.....lll..lll..ll............a.d.adaddd.aaaddd...ddbbbdd
F - --- --- --- --- --- --- --- --- --- --- --- ---.--- --- --- --- --===-- --- -	f.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fff.fff.ffeeeff.fff.f
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                     .                .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.....................a................d
F    ##,,,,"     ##       "##"    ##,,,,"            .  . ....o.     . ..      .o	...jjjjjjj.....jj.......jjjj....jjjjjjj............d..a.ddddbd.....a.dd......db
F    ##          ##       ,##,    ##                ...oo...ooo..    ......	...kk..........kk.......kkkk....kk................dddbbdadbbbdd....adddad
F    ##          ##     ,#"  "#,  ##            . . ...... ......   ..ooo..	...ll..........ll.....lll..lll..ll............a.d.adaddd.aaaddd...ddbbbdd
F - --- --- --- --- --- --- --- --- --- --- --- ---.--- --- --- --- ---.-===--- -	f.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fff.fff.fffafeeefff.f
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                                       .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.......................................d
F    ##,,,,"     ##       "##"    ##,,,,"            .  . .......    .        ..o	...jjjjjjj.....jj.......jjjj....jjjjjjj............d..a.dadddda....a........adb
F    ##          ##       ,##,    ##                ..oo. ..ooo....  .......	...kk..........kk.......kkkk....kk................ddbbd.adbbbddad..addddad
F    ##          ##     ,#"  "#,  ##            . .. ..... ..... .   .......	...ll..........ll.....lll..lll..ll............a.da.addda.ddaad.a...addddda
F  --- --- --- --- --- --- --- --- --- --- --- ---o--- --- --- --- ---.--- -===--	.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfff.fff.fff.fff.fffdfff.feeeff
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",                                       .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii.......................................d
F    ##,,,,"     ##       "##"    ##,,,,"            .  . .......    .         .o	...jjjjjjj.....jj.......jjjj....jjjjjjj............d..a.dadddda....a.........db
F    ##          ##       ,##,    ##                ..oo. ..oooo...  .......	...kk..........kk.......kkkk....kk................ddbbd.adbbbbdad..addddad
F    ##          ##     ,#"  "#,  ##            . .. ..... .......   .......	...ll..........ll.....lll..lll..ll............a.da.addda.ddaadda...addddda
F  --- --- --- --- --- --- --- --- --- --- --- ---o--- --- --- --- ---.--- --- ==	.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffbfff.fff.fff.fff.fffdfff.fff.ee
F 	
F    ##"""",  """##"""  "#,  ,#"  ##"""",        .               .              .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii........a...............a..............d
F    ##,,,,"     ##       "##"    ##,,,,"            .    .......              .o	...jjjjjjj.....jj.......jjjj....jjjjjjj............d....dadddda..............db
F    ##          ##       ,##,    ##                ..oo. ..oooo...  .......	...kk..........kk.......kkkk....kk................ddbbd.adbbbbdad..addddad
F    ##          ##     ,#"  "#,  ##              .  ....  ........  .......	...ll..........ll.....lll..lll..ll..............d..addd..ddadddad..addddda
F --- --- --- --- --- --- --- --- --- --- --- ---.--- --- --- --- --- ---.--- ---	fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fff.fff.fff.fffdfff.fff
S 	
S    ##"""",  """##"""  "#,  ,#"  ##"""",        .               .              .	...iiiiiii..iiiiiiii..iii..iii..iiiiiii........a...............a..............d
S    ##,,,,"     ##       "##"    ##,,,,"            .    .......              .o	...jjjjjjj.....jj.......jjjj....jjjjjjj............d....dadddda..............db
S    ##          ##       ,##,    ##                ..oo. ..oooo...  .......	...kk..........kk.......kkkk....kk................ddbbd.adbbbbdad..addddad
S    ##          ##     ,#"  "#,  ##              .  ....  ........  .......	...ll..........ll.....lll..lll..ll..............d..addd..ddadddad..addddda
S --- --- --- --- --- --- --- --- --- --- --- ---.--- --- --- --- --- ---.--- ---	fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fff.fffdfff.fff.fff.fff.fff.fffdfff.fff
'
# <<< ptxp brand frames <<<

usage() {
  cat <<'EOF'
Install ptxp, the Platinum Experience: cloud-first development on Platinum.

  curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh
  curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh -s -- [options]

Options:
  --version X.Y.Z   install this version (default: the latest release)
  --force           reinstall even when this version is installed
  --uninstall       remove ptxp (your login in ~/.config/platinum stays)
  -h, --help        this help

Environment: PTXP_VERSION, PTXP_INSTALL_DIR (default ~/.local/bin),
PTXP_DOWNLOAD_BASE, PTXP_GH, NO_COLOR, PTXP_NO_ANIM.

When platinum.dev cannot serve the release, a signed-in gh (gh auth login)
downloads it from GitHub; its SHA256SUMS is checked the same way.
EOF
}

# ── output ───────────────────────────────────────────────────────────────────

ui_init() {
  UI_TTY=0
  if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then UI_TTY=1; fi
  UI_COLOR=0
  if [ "$UI_TTY" = 1 ] && [ -z "${NO_COLOR:-}" ]; then UI_COLOR=1; fi
  UI_ANIM=0
  if [ "$UI_COLOR" = 1 ] && [ -z "${PTXP_NO_ANIM:-}" ] && [ -z "${CI:-}" ]; then UI_ANIM=1; fi
  if [ "$UI_TTY" = 1 ]; then
    G_OK="✓" G_FAIL="✗" G_WARN="!" G_SKIP="–" G_ARROW="→" SEP="·" ELL="…"
  else
    G_OK="ok" G_FAIL="x" G_WARN="!" G_SKIP="-" G_ARROW="->" SEP="-" ELL="..."
  fi
  # The palette (DESIGN.md "Palette"): truecolor when the terminal says so,
  # else the 256-color column. Warn and Err color only their glyph.
  C_S="" C_D="" C_A="" C_W="" C_E="" C_0=""
  if [ "$UI_COLOR" = 1 ]; then
    esc="$(printf '\033')"
    C_S="${esc}[1m" C_0="${esc}[0m"
    case "${COLORTERM:-}" in
      truecolor | 24bit)
        C_D="${esc}[38;2;140;140;150m" C_A="${esc}[38;2;110;190;255m"
        C_W="${esc}[38;2;245;180;80m" C_E="${esc}[38;2;248;113;113m" UI_TRUE=1 ;;
      *)
        C_D="${esc}[38;5;245m" C_A="${esc}[38;5;75m"
        C_W="${esc}[38;5;215m" C_E="${esc}[38;5;203m" UI_TRUE=0 ;;
    esac
  fi
  ui_pid=""
  ui_stty=""
  ui_step=""
  ui_t0=0
}

# The renderer. Its text is awk, not shell; paths reach it through the
# environment (PTXP_UI_DIR), never -v (which rewrites backslashes) or a
# command string.
# shellcheck disable=SC2016
ui_awk='
# DESIGN.md "The brand": the band is brand::field of ptxp-ui, played from
# the frames in ptxp_frames: the condensing frames once, then the calm loop,
# and the frozen frame at the end. One byte per cell (GLYPH maps it back):
# substr counts bytes in mawk and macOS awk.
function load(path,   line, n, tab, k, p) {
  NF_ = 0; NS = 0
  while ((getline line < path) > 0) {
    if (substr(line, 1, 2) == "I ") {
      n = split(line, p, " ")
      INK[p[2]] = ESC "[0;" (p[5] == 1 ? "1;" : "") (truecolor == 1 ? "38;2;" p[3] : "38;5;" p[4]) "m"
    } else if (substr(line, 1, 2) == "F " || substr(line, 1, 2) == "S ") {
      tab = index(line, "\t")
      k = substr(line, 1, 1)
      if (k == "F") { FC[NF_] = substr(line, 3, tab - 3); FI[NF_] = substr(line, tab + 1); NF_++ }
      else { SC[NS] = substr(line, 3, tab - 3); SI[NS] = substr(line, tab + 1); NS++ }
    }
  }
  close(path)
  NFR = int(NF_ / H)
}
# One band row: an SGR per ink run; blanks never switch ink.
function paint(cells, inks,   x, c, i, s, cur, n) {
  s = ""; cur = ""; n = length(cells)
  for (x = 1; x <= n; x++) {
    c = substr(cells, x, 1); i = substr(inks, x, 1)
    if (i != "." && i != cur) { cur = i; s = s INK[i] }
    s = s ((c in GLYPH) ? GLYPH[c] : c)
  }
  return s (cur == "" ? "" : RESET)
}
function band(f, y,   idx) {
  if (stopping && NS == H) return paint(SC[y], SI[y])
  idx = f < NFR ? f : CONDENSE + (f - CONDENSE) % (NFR - CONDENSE)
  return paint(FC[idx * H + y], FI[idx * H + y])
}
function size(b) {
  if (b >= 1000000) return sprintf("%.1f MB", b / 1000000)
  if (b >= 1000) return sprintf("%.1f KB", b / 1000)
  return b " B"
}
function header_total(path,   line, n, t) {
  t = ""
  while ((getline line < path) > 0) {
    sub(/\r$/, "", line)
    if (tolower(substr(line, 1, 15)) == "content-length:") { n = substr(line, 16); gsub(/[^0-9]/, "", n); t = n }
  }
  close(path)
  return t + 0
}
function file_size(   got, cmd) {
  got = 0; cmd = "{ wc -c < \"$PTXP_UI_DIR/dl\"; } 2>/dev/null"
  cmd | getline got; close(cmd)
  return got + 0
}
function compose(   n, y, line, label, detail, mode, total, got, filled, bar, c, secs) {
  n = 0
  R[n++] = ""
  if (banner == 1 && NFR > CONDENSE) {
    for (y = 0; y < H; y++) R[n++] = band(frame, y)
  }
  R[n++] = "   " BOLD "PTXP" RESET "  the Platinum Experience " FAINT "·" RESET " " DIM "cloud-first development" RESET
  R[n++] = ""
  line = ""
  if ((getline line < titlef) <= 0) line = ""
  close(titlef)
  R[n++] = line
  R[n++] = ""
  while ((getline line < logf) > 0) R[n++] = line
  close(logf)
  label = ""; detail = ""; mode = ""
  if ((getline label < activef) > 0) { getline detail < activef; getline mode < activef }
  close(activef)
  if (label != "") {
    if (label != alabel) { alabel = label; af0 = frame }
    if (mode == "dl") {
      got = file_size(); total = header_total(UIDIR "/dl.h")
      detail = size(got)
      if (total > 0) {
        filled = int(got * 20 / total); if (filled > 20) filled = 20
        bar = AC
        for (c = 0; c < 20; c++) { if (c == filled) bar = bar FAINT; bar = bar (c < filled ? "█" : "░") }
        detail = bar RESET DIM "  " size(got) " / " size(total)
      } else detail = DIM detail
      secs = (frame - af0) * 0.12
      if (secs >= 0.36 && got > 0) detail = detail " · " size(got / secs) "/s"
      R[n++] = "  " AC SPIN[frame % 10 + 1] RESET " " sprintf("%-12s", label) " " detail RESET
    } else
      R[n++] = "  " AC SPIN[frame % 10 + 1] RESET " " sprintf("%-12s", label) (detail == "" ? "" : " " DIM detail RESET)
  } else alabel = ""
  return n
}
# Cursor to region row i (row 0 is the line the renderer started on); rows
# past the bottom are made with newlines.
function go(i) {
  if (i >= existing) {
    go(existing - 1)
    while (existing <= i) { printf "\n"; existing++; cur = existing - 1 }
    return
  }
  if (i < cur) printf "%s[%dA", ESC, cur - i
  else if (i > cur) printf "%s[%dB", ESC, i - cur
  cur = i
}
function draw(n,   i) {
  for (i = 0; i < n; i++) {
    if ((i in PREV) && PREV[i] == R[i]) continue
    PREV[i] = R[i]
    # A row scrolled off the top can no longer be reached: leave it.
    if (i < existing - TH) continue
    go(i); printf "\r%s[2K%s", ESC, R[i]
  }
  for (i = n; i < pn; i++) { if (i >= existing - TH) { go(i); printf "\r%s[2K", ESC }; delete PREV[i] }
  pn = n
  fflush()
}
BEGIN {
  ESC = "\033"; H = 6; CONDENSE = 9
  GLYPH["#"] = "█"; GLYPH["\""] = "▀"; GLYPH[","] = "▄"; GLYPH["o"] = "•"; GLYPH["."] = "·"; GLYPH["-"] = "─"; GLYPH["="] = "━"
  RESET = ESC "[0m"; BOLD = ESC "[1m"
  if (truecolor == 1) {
    DIM = ESC "[38;2;140;140;150m"; FAINT = ESC "[38;2;82;82;91m"; AC = ESC "[38;2;110;190;255m"
  } else {
    DIM = ESC "[38;5;245m"; FAINT = ESC "[38;5;239m"; AC = ESC "[38;5;75m"
  }
  load(ENVIRON["PTXP_FRAMES"])
  if (dump == 1) {
    # One frame as text (tests): its cells, a tab, one ink letter per cell.
    idx = frame < NFR ? frame : CONDENSE + (frame - CONDENSE) % (NFR - CONDENSE)
    for (y = 0; y < H; y++) {
      a = ""; c = FC[idx * H + y]
      for (x = 1; x <= length(c); x++) { ch = substr(c, x, 1); a = a ((ch in GLYPH) ? GLYPH[ch] : ch) }
      print a "\t" FI[idx * H + y]
    }
    exit
  }
  split("⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏", SPIN, " ")
  UIDIR = ENVIRON["PTXP_UI_DIR"]
  titlef = UIDIR "/title"; logf = UIDIR "/log"; activef = UIDIR "/active"; stopf = UIDIR "/stop"
  TH = height + 0; if (TH < 5) TH = 24
  frame = 0; existing = 1; cur = 0; pn = 0; alabel = ""
  printf "%s[?25l%s[?7l", ESC, ESC
  while (1) {
    stopping = ((getline tmp < stopf) >= 0); close(stopf)
    n = compose()
    draw(n)
    if (stopping) break
    if (system("kill -0 " ppid " 2>/dev/null && { sleep 0.12 2>/dev/null || sleep 1; }") != 0) break
    frame++
  }
  go(n - 1)
  printf "\n%s[?7h%s[?25h", ESC, ESC
  fflush()
}
'

# ui_start: the renderer, on a terminal with animation; plain output prints
# the wordmark once.
ui_start() {
  if [ "$UI_ANIM" = 1 ]; then
    : > "$tmp/log"
    : > "$tmp/title"
    ui_dims="$(stty size < /dev/tty 2>/dev/null || true)"
    ui_rows="${ui_dims%% *}"
    ui_cols="${ui_dims##* }"
    case "$ui_cols" in "" | 0 | *[!0-9]*) ui_cols="${COLUMNS:-80}" ;; esac
    case "$ui_rows" in "" | 0 | *[!0-9]*) ui_rows="${LINES:-24}" ;; esac
    case "$ui_cols" in "" | *[!0-9]*) ui_cols=80 ;; esac
    # One column short of the edge, so a full row never wraps; capped at 120.
    ui_width=$((ui_cols - 1))
    [ "$ui_width" -le 120 ] || ui_width=120
    # The band is drawn at its own width (79, an 80-column terminal's): narrower, the wordmark alone.
    ui_banner=0
    [ "$ui_width" -lt 79 ] || ui_banner=1
    printf '%s' "$ptxp_frames" > "$tmp/frames"
    # Keys typed meanwhile (Ctrl-C's ^C too) would echo into the middle of a
    # frame's escape sequences, and Ctrl-C flushes the terminal's pending
    # output, half a frame with it, so the renderer loses track of the cursor.
    # Nothing reads keys here: echo and the flush are off until the end.
    ui_stty="$(stty -g < /dev/tty 2>/dev/null)" &&
      { stty -echo noflsh < /dev/tty 2>/dev/null || stty -echo < /dev/tty 2>/dev/null; } || ui_stty=""
    PTXP_UI_DIR="$tmp" PTXP_FRAMES="$tmp/frames" awk -v banner="$ui_banner" -v truecolor="$UI_TRUE" \
      -v width="$ui_width" -v height="$ui_rows" -v ppid="$$" "$ui_awk" >&2 &
    ui_pid=$!
  else
    printf '   %sPTXP%s  the Platinum Experience %s%s%s %scloud-first development%s\n\n' "$C_S" "$C_0" "$C_D" "$SEP" "$C_0" "$C_D" "$C_0" >&2
  fi
}

# ui_stop: freeze the renderer on its last frame; the cursor and line wrap
# come back on every path (the awk loop also stops when this shell dies).
ui_stop() {
  if [ -n "$ui_pid" ]; then
    rm -f "$tmp/active"
    : > "$tmp/stop"
    wait "$ui_pid" 2>/dev/null
    ui_pid=""
    [ -z "$ui_stty" ] || stty "$ui_stty" < /dev/tty 2>/dev/null
    ui_stty=""
  fi
}

# A finished line: the renderer's list, or stderr.
ui_line() {
  if [ -n "$ui_pid" ]; then printf '%s\n' "$1" >> "$tmp/log"; else printf '%s\n' "$1" >&2; fi
}

title() {
  t_line="  $1${2:+  ${C_D}$2${C_0}}"
  if [ -n "$ui_pid" ]; then
    printf '%s\n' "$t_line" > "$tmp/title.tmp" && mv -f "$tmp/title.tmp" "$tmp/title"
  else
    printf '%s\n\n' "$t_line" >&2
  fi
}

# step <label> [detail] [mode]: the active step (written whole, then
# renamed, so a tick never reads half a file). Plain output prints only results.
step() {
  ui_step="$1"
  ui_t0="$(now_ms)"
  [ -n "$ui_pid" ] || return 0
  printf '%s\n%s\n%s\n' "$1" "${2:-}" "${3:-}" > "$tmp/active.tmp" && mv -f "$tmp/active.tmp" "$tmp/active"
}

# done_line <glyph> <label> <detail> [time]: `  ✓ label   detail ……… 0.4 s`,
# the time right-aligned at column 80 (or the terminal's edge) as ptxp-ui does.
done_line() {
  ui_step=""
  [ -z "$ui_pid" ] || rm -f "$tmp/active"
  dl_label="$(printf '%-12s' "$2")"
  dl_line="  $1 $dl_label${3:+ ${C_D}$3${C_0}}"
  if [ -n "${4:-}" ]; then
    # Visible width: 2 + glyph + 1 + label + detail (details are ASCII here).
    dl_used=$((2 + 1 + 1 + ${#dl_label} + ${3:+1} + ${#3}))
    dl_edge=80
    if [ "${ui_width:-80}" -lt 80 ]; then dl_edge=$ui_width; fi
    dl_gap=$((dl_edge - dl_used - ${#4}))
    [ "$dl_gap" -ge 2 ] || dl_gap=2
    dl_line="$dl_line$(printf '%*s' "$dl_gap" '')${C_D}$4${C_0}"
  fi
  ui_line "$dl_line"
}

ok() { done_line "${C_A}${G_OK}${C_0}" "$1" "${2:-}" "$(took)"; }
skip() { done_line "${C_D}${G_SKIP}${C_0}" "$1" "${2:-}"; }
warn() { done_line "${C_W}${G_WARN}${C_0}" "$1" "${2:-}"; }

# fail <message> [hint]: the active step fails with the message; the hint is
# the command or setting that fixes it. Printed after the renderer stops, so
# a long message wraps instead of being clipped, and the error ends the output.
fail() {
  f_label="${ui_step:-ptxp}"
  ui_stop
  done_line "${C_E}${G_FAIL}${C_0}" "$f_label" "$1"
  if [ -n "${2:-}" ]; then printf '    %s %s\n' "$G_ARROW" "$2" >&2; fi
  cleanup
  exit 1
}

note() { printf '  %s\n' "$1" >&2; }

# Milliseconds since the epoch: GNU/busybox date, else perl (macOS), else
# whole seconds.
now_ms() {
  nm="$(date +%s%N 2>/dev/null)"
  case "$nm" in
    *N | "" | *[!0-9]*)
      perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000' 2>/dev/null || echo "$(($(date +%s) * 1000))" ;;
    *) echo "$((nm / 1000000))" ;;
  esac
}

# `40 ms`, `0.4 s`, `12 s`: ptxp-ui's fmt_duration.
took() {
  tk=$(($(now_ms) - ui_t0))
  if [ "$tk" -lt 100 ]; then printf '%d ms' "$tk"
  elif [ "$tk" -lt 9950 ]; then printf '%d.%d s' "$(((tk + 50) / 1000))" "$((((tk + 50) % 1000) / 100))"
  else printf '%d s' "$(((tk + 500) / 1000))"; fi
}

# 1234567 -> 1.2 MB
fmt_size() {
  if [ "$1" -ge 1000000 ]; then
    fs=$((($1 + 50000) / 100000)); printf '%d.%d MB' "$((fs / 10))" "$((fs % 10))"
  elif [ "$1" -ge 1000 ]; then
    fs=$((($1 + 50) / 100)); printf '%d.%d KB' "$((fs / 10))" "$((fs % 10))"
  else printf '%d B' "$1"; fi
}

# ~ for $HOME (display only).
tilde() {
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# ── platform and release ─────────────────────────────────────────────────────

# The release target of this computer (DESIGN.md "Releases").
detect_target() {
  os="$(uname -s 2>/dev/null)"
  arch="$(uname -m 2>/dev/null)"
  case "$arch" in
    x86_64 | amd64) arch=x86_64 ;;
    arm64 | aarch64) arch=aarch64 ;;
    *) step "Platform"; fail "no ptxp build for $os $arch" "ptxp ships for macOS and Linux on x86_64 and arm64" ;;
  esac
  case "$os" in
    Darwin)
      # A shell under Rosetta reports x86_64 on Apple silicon: take the native build.
      if [ "$arch" = x86_64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=aarch64; fi
      target="$arch-apple-darwin"
      platform="macOS $([ "$arch" = aarch64 ] && echo arm64 || echo x86_64)" ;;
    Linux)
      # Static musl: one binary for every distribution, and the box's own.
      target="$arch-unknown-linux-musl"
      platform="Linux $arch" ;;
    MINGW* | MSYS* | CYGWIN*)
      step "Platform"; fail "Windows is not supported" "run this in WSL: wsl -- sh -c 'curl -fsSL https://www.platinum.dev/ptxp/install.sh | sh'" ;;
    *) step "Platform"; fail "no ptxp build for $os" "ptxp ships for macOS and Linux" ;;
  esac
}

# fetch <url> <file> [headers-file]: curl or wget into a file. Children never
# read stdin: under curl | sh, stdin is the rest of this script.
# PTXP is a per-org feature: platinum.dev serves releases only with the
# user's Platinum key (PLATINUM_API_KEY), sent as a header from a 0600 file
# (never a command-line argument).
auth_header() {
  [ -n "${PLATINUM_API_KEY:-}" ] || return 1
  case "$1" in https://*) ;; *) return 1 ;; esac
  if [ ! -f "$tmp/auth.h" ]; then
    (umask 077 && printf 'Authorization: Bearer %s\n' "$PLATINUM_API_KEY" > "$tmp/auth.h")
  fi
}

fetch() {
  rm -f "$2" "$2.err"
  if command -v curl >/dev/null 2>&1; then
    set -- "$1" "$2" "${3:-}"
    if auth_header "$1"; then hdr="$tmp/auth.h"; else hdr=/dev/null; fi
    if [ -n "$3" ]; then
      curl -fsSL --proto-redir =https --connect-timeout 15 --speed-limit 1024 --speed-time 60 --max-time 1800 --retry 2 --retry-delay 1 \
        -H @"$hdr" -D "$3" -o "$2" "$1" 2>"$2.err" </dev/null
    else
      curl -fsSL --proto-redir =https --connect-timeout 15 --speed-limit 1024 --speed-time 60 --max-time 1800 --retry 2 --retry-delay 1 \
        -H @"$hdr" -o "$2" "$1" 2>"$2.err" </dev/null
    fi
  elif command -v wget >/dev/null 2>&1; then
    case "$1" in
      file://*) cp "${1#file://}" "$2" 2>"$2.err" ;;
      *) wget -q -T 60 -t 3 -O "$2" "$1" 2>"$2.err" </dev/null ;;
    esac
  else
    echo "neither curl nor wget is installed" > "$2.err"
    return 1
  fi
}

# Why a fetch failed, in one line.
fetch_error() {
  fe="$(sed -n 's/^curl: ([0-9]*) //p' "$1.err" 2>/dev/null | tail -n 1)"
  [ -n "$fe" ] || fe="$(tail -n 1 "$1.err" 2>/dev/null)"
  printf '%s' "${fe:-download failed}"
}

# gh, installed and signed in (`gh auth token` reads its own config, no
# network; the token goes nowhere). The fallback when platinum.dev cannot
# serve a release; $gh_bin is PTXP_GH or gh.
gh_ready() {
  command -v "$gh_bin" >/dev/null 2>&1 && "$gh_bin" auth token </dev/null >/dev/null 2>&1
}

# The newest ptxp release on GitHub into $version, through gh.
gh_latest() {
  gh_ready || return 1
  version="$("$gh_bin" release list -R "$PTXP_REPO" --limit 100 --json tagName,isDraft,isPrerelease \
    -q '[.[] | select((.isDraft | not) and (.isPrerelease | not)) | .tagName | select(startswith("ptxp-v"))][0] // ""' \
    </dev/null 2>"$tmp/gh.err")" || return 1
  [ -n "$version" ]
}

# $tag's $asset and SHA256SUMS from GitHub into $tmp/dl and $tmp/SHA256SUMS.
gh_download() {
  gh_ready || return 1
  rm -rf "$tmp/gh" && mkdir -p "$tmp/gh" &&
    "$gh_bin" release download "$tag" -R "$PTXP_REPO" -p "$asset" -p SHA256SUMS -D "$tmp/gh" --clobber \
      </dev/null >/dev/null 2>"$tmp/gh.err" &&
    mv -f "$tmp/gh/$asset" "$tmp/dl" && mv -f "$tmp/gh/SHA256SUMS" "$tmp/SHA256SUMS"
}

# The version to install: --version, PTXP_VERSION, else the latest release.
resolve_version() {
  step "Release"
  if [ -n "$want" ]; then
    version="$want"
    release_note="pinned"
  elif [ "$base" = "$PTXP_GITHUB_BASE" ] || [ -n "${PTXP_RELEASES_API:-}" ]; then
    api="${PTXP_RELEASES_API:-https://api.github.com/repos/$PTXP_REPO/releases?per_page=100}"
    fetch "$api" "$tmp/releases.json" ||
      fail "could not list releases: $(fetch_error "$tmp/releases.json")" "pick one: sh -s -- --version X.Y.Z"
    # Newest first; the first ptxp-v tag that is not a prerelease. The
    # listing is split at commas so pretty and compact JSON parse alike.
    version="$(tr ',' '\n' < "$tmp/releases.json" | awk -F'"' '
      /"tag_name"[ ]*:/ { tag = $4 }
      /"prerelease"[ ]*:[ ]*false/ { if (tag ~ /^ptxp-v/) { print tag; exit } }')"
    [ -n "$version" ] || fail "no ptxp release is published yet" "pick one: sh -s -- --version X.Y.Z"
    release_note="latest"
  elif fetch "$base/latest" "$tmp/latest"; then
    version="$(tr -d ' \r\n\t' < "$tmp/latest")"
    release_note="latest"
  elif gh_latest; then
    via_gh=1
    release_note="latest, from GitHub"
  else
    fail "could not read $base/latest: $(fetch_error "$tmp/latest")" "pick one: sh -s -- --version X.Y.Z, or sign in to gh (gh auth login) to install from GitHub"
  fi
  version="${version#ptxp-v}"
  version="${version#v}"
  case "$version" in
    "" | *[!0-9A-Za-z.+-]*) fail "not a version: $version" "versions look like 0.1.0" ;;
  esac
  tag="ptxp-v$version"
}

# The version an installed ptxp reports (`ptxp 0.1.0`), empty when none runs.
installed_version() {
  [ -x "$1" ] || return 0
  # The braces: a binary that dies on a signal makes dash print "Aborted".
  # A binary that hangs (half written, wedged) is killed after 10 s: the
  # installer never waits on the thing it is replacing.
  { "$1" --version </dev/null 2>/dev/null & iv_pid=$!
    ( sleep 10; kill -9 "$iv_pid" 2>/dev/null ) >/dev/null 2>&1 & iv_kill=$!
    wait "$iv_pid" 2>/dev/null; kill "$iv_kill" 2>/dev/null; } 2>/dev/null | awk 'NR == 1 { print $2 }'
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{ print $NF }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  fi
}

# ── install ──────────────────────────────────────────────────────────────────

# download <url>: the archive into $tmp/dl, SHA256SUMS beside it in parallel.
# The renderer draws the bar from the file's size and the Content-Length in
# $tmp/dl.h (curl writes headers as they arrive). Plain output gets a line
# per 10 % once a download runs past a second.
download() {
  step "Download" "$asset" dl
  if [ "$via_gh" = 1 ]; then
    gh_download || fail "could not download $tag from GitHub: $(tail -n 1 "$tmp/gh.err" 2>/dev/null)" "check gh auth status, or pick another --version"
    dl_bytes="$(wc -c < "$tmp/dl" | tr -d ' ')"
    ok "Downloaded" "$asset $SEP $(fmt_size "$dl_bytes") $SEP GitHub"
    return 0
  fi
  fetch "$base/$tag/SHA256SUMS" "$tmp/SHA256SUMS" &
  sums_pid=$!
  fetch "$1" "$tmp/dl" "$tmp/dl.h" &
  dl_pid=$!
  if [ -z "$ui_pid" ]; then
    dl_shown=0 dl_ticks=0
    while kill -0 "$dl_pid" 2>/dev/null; do
      sleep 0.05 2>/dev/null || sleep 1
      dl_ticks=$((dl_ticks + 1))
      [ "$dl_ticks" -ge 20 ] && [ $((dl_ticks % 5)) = 0 ] || continue
      dl_total="$(tr -d '\r' < "$tmp/dl.h" 2>/dev/null | awk 'tolower($1) == "content-length:" { n = $2 } END { print n + 0 }')"
      dl_got="$(wc -c < "$tmp/dl" 2>/dev/null | tr -d ' ')"
      [ "${dl_total:-0}" -gt 0 ] && [ -n "$dl_got" ] || continue
      dl_pct=$((dl_got * 100 / dl_total / 10 * 10))
      if [ "$dl_pct" -gt "$dl_shown" ] && [ "$dl_pct" -lt 100 ]; then
        dl_shown=$dl_pct
        printf '    %d%% %s / %s\n' "$dl_pct" "$(fmt_size "$dl_got")" "$(fmt_size "$dl_total")" >&2
      fi
    done
  fi
  wait "$dl_pid"
  dl_rc=$?
  dl_pid=""
  wait "$sums_pid"
  sums_rc=$?
  sums_pid=""
  # platinum.dev could not serve it (no key, a deployment without its GitHub
  # token): GitHub through a signed-in gh, else the error platinum.dev gave.
  if { [ "$dl_rc" != 0 ] || [ "$sums_rc" != 0 ]; } && gh_download; then
    dl_bytes="$(wc -c < "$tmp/dl" | tr -d ' ')"
    ok "Downloaded" "$asset $SEP $(fmt_size "$dl_bytes") $SEP GitHub"
    return 0
  fi
  if [ "$dl_rc" != 0 ]; then
    case "$(fetch_error "$tmp/dl")" in
      *404* | *"open file"* | *"No such file"*)
        fail "ptxp $version has no build for $target" "check the version, or see https://github.com/$PTXP_REPO/releases" ;;
      *) fail "$(fetch_error "$tmp/dl")" "check the connection and run the installer again" ;;
    esac
  fi
  [ "$sums_rc" = 0 ] || fail "could not read SHA256SUMS: $(fetch_error "$tmp/SHA256SUMS")" "run the installer again"
  dl_bytes="$(wc -c < "$tmp/dl" | tr -d ' ')"
  ok "Downloaded" "$asset $SEP $(fmt_size "$dl_bytes")"
}

verify() {
  step "Verify"
  expected="$(awk -v a="$asset" '$2 == a || $2 == "*" a { print $1; exit }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "SHA256SUMS of $tag does not list $asset" "the release is incomplete; try another --version"
  actual="$(sha256_of "$tmp/dl")"
  [ -n "$actual" ] || fail "no sha256sum, shasum or openssl to check the download" "install one of them"
  [ "$actual" = "$expected" ] ||
    fail "checksum mismatch for $asset (got ${actual%"${actual#????????????}"}$ELL, want ${expected%"${expected#????????????}"}$ELL)" "nothing was installed; run the installer again"
  ok "Verified" "sha256 ${actual%"${actual#????????????}"}$ELL"
}

install_binary() {
  step "Install"
  mkdir -p "$tmp/x"
  tar -xzf "$tmp/dl" -C "$tmp/x" 2>"$tmp/tar.err" </dev/null ||
    fail "could not unpack $asset: $(tail -n 1 "$tmp/tar.err")" "run the installer again"
  src="$tmp/x/ptxp"
  [ -f "$src" ] || src="$(find "$tmp/x" -type f -name ptxp 2>/dev/null | head -n 1)"
  [ -n "$src" ] && [ -f "$src" ] || fail "$asset has no ptxp binary" "the release is broken; try another --version"
  mkdir -p "$dir" 2>/dev/null || fail "cannot create $(tilde "$dir")" "set PTXP_INSTALL_DIR to a directory you own"
  # Staged next to the target and renamed over it: a running ptxp (the link
  # daemon) keeps its old inode, where an in-place write fails with ETXTBSY.
  stage="$dir/.ptxp.$$"
  { cp "$src" "$stage" && chmod 755 "$stage"; } 2>/dev/null ||
    fail "cannot write to $(tilde "$dir")" "set PTXP_INSTALL_DIR to a directory you own"
  # It must run here before it replaces anything. On macOS this first exec
  # of a new file also pays the system's one-time scan (~0.2 s), here
  # rather than on the first `ptxp`.
  got="$(installed_version "$stage")"
  if [ -z "$got" ]; then
    rm -f "$stage"; stage=""
    fail "the downloaded ptxp does not run on this computer ($target)" "report it with the output of: uname -a"
  fi
  mv -f "$stage" "$dir/ptxp" || fail "cannot replace $(tilde "$dir/ptxp")" "check the permissions of $(tilde "$dir")"
  stage=""
  if [ -n "$have" ] && [ "$have" != "$got" ]; then
    ok "Installed" "$(tilde "$dir/ptxp") $SEP $have $G_ARROW $got"
  else
    ok "Installed" "$(tilde "$dir/ptxp")"
  fi
}

# The shell hook ships with the CLI: its block goes into the rc files, but it
# opens your computer on Platinum only in the folders you add (`ptxp hook
# add`, or onboarding and `ptxp move` add the projects they move). With no
# folders every shell stays local. The switch (`ptxp hook on|off`) is kept.
install_hook() {
  step "Shell hook"
  if "$dir/ptxp" hook install </dev/null >/dev/null 2>&1; then
    ok "Shell hook" "only in folders you add $SEP ptxp hook add <folder>"
  else
    skip "Shell hook" "not installed $SEP ptxp hook install"
  fi
}

# PATH advice, after the renderer stopped so nothing clips it. The rc file is
# the user's: we print the line, never edit it.
path_advice() {
  case ":${PATH:-}:" in
    *":$dir:"*)
      first="$(command -v ptxp 2>/dev/null)"
      if [ -n "$first" ] && [ "$first" != "$dir/ptxp" ]; then
        printf '\n  %s%s%s %s comes first on your PATH; remove it or put %s before it\n' \
          "$C_W" "$G_WARN" "$C_0" "$(tilde "$first")" "$(tilde "$dir")" >&2
      fi
      return 0 ;;
  esac
  case "$dir" in
    "$HOME"/*) pdir="\$HOME${dir#"$HOME"}" ;;
    *) pdir="$dir" ;;
  esac
  case "$(basename "${SHELL:-sh}")" in
    zsh) rc="~/.zshrc" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then rc="~/.bash_profile"; else rc="~/.bashrc"; fi ;;
    fish) rc="" ;;
    *) rc="~/.profile" ;;
  esac
  printf '\n  %s%s%s %s is not on your PATH. Add it, then open a new terminal:\n' "$C_W" "$G_WARN" "$C_0" "$(tilde "$dir")" >&2
  if [ -n "$rc" ]; then
    printf "      echo 'export PATH=\"%s:\$PATH\"' >> %s\n" "$pdir" "$rc" >&2
  else
    printf '      fish_add_path %s\n' "$(tilde "$dir")" >&2
  fi
}

do_install() {
  detect_target
  title "Installing ${C_S}ptxp${C_0}" "$platform"
  resolve_version
  ok "Release" "ptxp $version $SEP $release_note"
  asset="ptxp-$target.tar.gz"
  have="$(installed_version "$dir/ptxp")"
  if [ "$have" = "$version" ] && [ "$force" = 0 ]; then
    skip "Up to date" "$(tilde "$dir/ptxp") is $version ($G_ARROW --force reinstalls)"
    ui_stop
    path_advice
    return 0
  fi
  download "$base/$tag/$asset"
  verify
  install_binary
  install_hook
  ui_stop
  path_advice
  printf '\n  %s run %sptxp%s to move your development to the cloud%s\n' \
    "$G_ARROW" "$C_S" "$C_0$C_D" "$C_0" >&2
}

# The shell hook (`ptxp hook install`) sits in the rc files between these
# markers; the binary that wrote it removes it, while it still exists.
HOOK_BEGIN="# >>> platinum experience >>>"

hooked_rc() {
  for hr in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile"; do
    if [ -f "$hr" ] && grep -qF "$HOOK_BEGIN" "$hr" 2>/dev/null; then printf '%s\n' "$hr"; fi
  done
}

do_uninstall() {
  title "Uninstalling ${C_S}ptxp${C_0}"
  bin="$dir/ptxp"
  if [ ! -e "$bin" ]; then
    skip "Not installed" "nothing at $(tilde "$bin")"
    ui_stop
    return 0
  fi
  if [ -n "$(hooked_rc)" ]; then
    step "Shell hook"
    "$bin" hook uninstall </dev/null >/dev/null 2>&1
    left="$(hooked_rc | while read -r f; do tilde "$f"; printf ' '; done)"
    if [ -n "$left" ]; then
      warn "Shell hook" "still in ${left% }: delete the platinum experience block"
    else
      ok "Shell hook" "removed"
    fi
  fi
  step "Remove"
  rm -f "$bin" || fail "cannot remove $(tilde "$bin")" "check the permissions of $(tilde "$dir")"
  ok "Removed" "$(tilde "$bin")"
  skip "Kept" "~/.config/platinum (your login, shared with pt)"
  ui_stop
}

cleanup() {
  [ -z "${dl_pid:-}" ] || kill "$dl_pid" 2>/dev/null
  [ -z "${sums_pid:-}" ] || kill "$sums_pid" 2>/dev/null
  [ -z "${stage:-}" ] || rm -f "$stage"
  [ -z "${tmp:-}" ] || rm -rf "$tmp"
  dl_pid="" sums_pid="" stage="" tmp=""
}

# Ctrl-C: background jobs of a non-interactive shell ignore SIGINT, so the
# renderer and the downloads live on until we stop them here.
interrupted() {
  i_label="$ui_step"
  ui_stop
  if [ -n "$i_label" ]; then done_line "${C_E}${G_FAIL}${C_0}" "$i_label" "interrupted"; fi
  cleanup
  exit 130
}

main() {
  want="${PTXP_VERSION:-}"
  force=0
  mode=install
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) [ $# -ge 2 ] || { echo "install.sh: --version needs a value" >&2; exit 2; }; want="$2"; shift ;;
      --version=*) want="${1#--version=}" ;;
      --force) force=1 ;;
      --uninstall) mode=uninstall ;;
      -h | --help) usage; exit 0 ;;
      # One frame of the field as text, for tests and parity with ptxp-ui.
      --dump-field)
        df="$(mktemp "${TMPDIR:-/tmp}/ptxp-frames.XXXXXX")" && printf '%s' "$ptxp_frames" > "$df"
        PTXP_FRAMES="$df" awk -v dump=1 -v frame="${3:-0}" "$ui_awk"; rm -f "$df"; exit 0 ;;
      *) echo "install.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
    esac
    shift
  done
  [ -n "${HOME:-}" ] || { echo "install.sh: HOME is not set" >&2; exit 1; }
  dir="${PTXP_INSTALL_DIR:-$HOME/.local/bin}"
  base="${PTXP_DOWNLOAD_BASE:-$PTXP_DEFAULT_BASE}"
  base="${base%/}"
  gh_bin="${PTXP_GH:-gh}"
  via_gh=0
  dl_pid="" sums_pid="" stage=""
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/ptxp-install.XXXXXX")" || { echo "install.sh: cannot create a temp dir" >&2; exit 1; }
  ui_init
  # Every exit restores the terminal (an unexpected one too: set -u).
  trap 'ui_stop; cleanup' EXIT
  trap interrupted INT TERM HUP
  ui_start
  if [ "$mode" = uninstall ]; then do_uninstall; else do_install; fi
  cleanup
}

main "$@"
